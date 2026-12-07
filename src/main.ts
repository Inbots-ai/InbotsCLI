// The one place that knows every part: it builds the adapters, fills the command
// table and hands both to dispatch. Later steps add their commands here.
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pkg from "../package.json" with { type: "json" };
import { createFileListenerLock } from "./adapters/driven/file-listener-lock.ts";
import { createFolderAgentInbox } from "./adapters/driven/folder-agent-inbox.ts";
import { createHttpInbotsApi } from "./adapters/driven/http-inbots-api.ts";
import { createFileSecretStore } from "./adapters/driven/secret-store/file-secret-store.ts";
import { createKeychainSecretStore } from "./adapters/driven/secret-store/keychain-secret-store.ts";
import { createSecretStorePicker } from "./adapters/driven/secret-store/secret-store-picker.ts";
import { createStderrDebugLog, NO_DEBUG } from "./adapters/driven/stderr-debug-log.ts";
import { dispatch, type Command, type CommandGroup, type Io } from "./adapters/driving/cli/command-dispatch.ts";
import { createAgentCreateCommand } from "./adapters/driving/cli/commands/agent/agent-create-command.ts";
import { createAgentEventsCommand } from "./adapters/driving/cli/commands/agent/agent-events-command.ts";
import { createAgentListCommand } from "./adapters/driving/cli/commands/agent/agent-list-command.ts";
import { createAgentSetupCommand } from "./adapters/driving/cli/commands/agent/agent-setup-command.ts";
import { createAuthLoginCommand } from "./adapters/driving/cli/commands/auth/auth-login-command.ts";
import { createAuthLogoutCommand } from "./adapters/driving/cli/commands/auth/auth-logout-command.ts";
import { createListenCommand } from "./adapters/driving/cli/commands/listen/listen-command.ts";
import { createListenStatusCommand } from "./adapters/driving/cli/commands/listen/listen-status-command.ts";
import { createWorkspaceListCommand } from "./adapters/driving/cli/commands/workspace/workspace-list-command.ts";
import { canOpenBrowser, openInBrowser } from "./adapters/driving/cli/open-in-browser.ts";
import { stopOnSignals } from "./adapters/driving/cli/stop-signals.ts";
import { startControlServer } from "./adapters/driving/http/control-server.ts";
import { startHookServer } from "./adapters/driving/http/hook-server.ts";
import type { CorePorts } from "./core/core-ports.ts";
import type { AgentInbox } from "./ports/agent-inbox.ts";
import type { DebugLog } from "./ports/debug-log.ts";
import type { InbotsApi } from "./ports/inbots-api.ts";
import type { ListenerLock } from "./ports/listener-lock.ts";
import type { SecretStore } from "./ports/secret-store.ts";

const PRODUCTION_API_URL = "https://www.inbots.co";

// What the agent and listen commands add to the core ports: this machine's agents, the listener lock, and
// the agents' signing secrets, which always live in credentials.json because the listener reads them on
// every event.
type LocalPorts = { inbox: AgentInbox; lock: ListenerLock; signingSecrets: SecretStore };

export async function main(argv: string[], io: Io): Promise<number> {
  const debug = process.env.INBOTS_DEBUG === "1" ? createStderrDebugLog(io.writeErr, () => new Date()) : NO_DEBUG;
  // One controller for the whole run: the first Ctrl-C, SIGTERM or SIGHUP aborts it; a second Ctrl-C quits.
  const controller = new AbortController();
  const signals = stopOnSignals(process, controller, io.writeErr, debug);
  // Built on first use, so help and --version never load the keychain or touch ~/.inbots. One file store
  // serves both: the picker's fallback and the signing secrets.
  const inbotsDir = join(homedir(), ".inbots");
  let fileStore: SecretStore | undefined;
  const fileSecretStore = () => (fileStore ??= createFileSecretStore({ path: join(inbotsDir, "credentials.json"), platform: process.platform, warn: io.writeErr, debug }));
  let corePorts: CorePorts | undefined;
  const ports = () => (corePorts ??= buildCorePorts(io, debug, fileSecretStore()));
  let builtLocalPorts: LocalPorts | undefined;
  // This machine only, with no sign-in: listen status never builds the picker or the keychain store.
  const localPorts = () => ({ ...(builtLocalPorts ??= buildLocalPorts(inbotsDir, debug, fileSecretStore())), debug });
  const agentPorts = () => ({ ...ports(), ...localPorts() });
  // agent events runs on every harness hook: no picker, no keychain, no sign-in, only the inbox and the API.
  const agentEventsPorts = () => ({ inbox: createFolderAgentInbox({ root: join(inbotsDir, "agents"), debug }), api: buildApi(debug), debug });
  const agentEventsWaitPorts = () => ({
    inbox: createFolderAgentInbox({ root: join(inbotsDir, "agents"), debug }),
    sleep: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
    now: Date.now,
    isAlive,
    debug,
  });

  const commands: Record<string, Command | CommandGroup> = {
    auth: {
      summary: "Sign this machine in to Inbots or out of it",
      subcommands: {
        login: createAuthLoginCommand({
          ports,
          hostname,
          sleep: (ms, signal) => sleep(ms, undefined, { signal }),
          canOpenBrowser: canOpenBrowser(process.env, process.stdin.isTTY === true, process.platform),
          openInBrowser: (url) => openInBrowser(url, process.platform),
        }),
        logout: createAuthLogoutCommand({ ports }),
      },
    },
    workspace: {
      summary: "See the workspaces you belong to",
      subcommands: { list: createWorkspaceListCommand({ ports }) },
    },
    agent: {
      summary: "Create your agents and set them up on this machine",
      subcommands: {
        create: createAgentCreateCommand({ ports }),
        events: createAgentEventsCommand({
          ports: agentEventsPorts,
          waitPorts: agentEventsWaitPorts,
          agentKey: () => process.env.INBOTS_AGENT_KEY,
          show: writeLine,
        }),
        list: createAgentListCommand({ ports: agentPorts }),
        setup: createAgentSetupCommand({ ports: agentPorts }),
      },
    },
    listen: {
      summary: "Receive your agents' messages on this machine",
      defaultCommand: createListenCommand({
        ports: agentPorts,
        servers: {
          startHookServer: (port, onEvent) => startHookServer({ debug }, port, onEvent),
          startControlServer: (control) => startControlServer({ debug }, control),
        },
        signals,
        now: () => new Date(),
        debug,
      }),
      subcommands: { status: createListenStatusCommand({ ports: localPorts }) },
    },
  };
  return dispatch(commands, argv, io, controller.signal, debug);
}

function buildCorePorts(io: Io, debug: DebugLog, file: SecretStore): CorePorts {
  const platform = process.platform;
  const warn = io.writeErr;
  const keychain = createKeychainSecretStore({ platform, debug });
  return {
    api: buildApi(debug),
    secrets: createSecretStorePicker(
      [
        { name: "keychain", store: keychain },
        { name: "file", store: file },
      ],
      warn,
      debug,
    ),
    debug,
  };
}

function buildApi(debug: DebugLog): InbotsApi {
  return createHttpInbotsApi({
    baseUrl: process.env.INBOTS_API_URL || PRODUCTION_API_URL,
    userAgent: `inbots-cli/${pkg.version} (${process.platform}; node ${process.versions.node})`,
    debug,
  });
}

// One line to stdout, resolved once written, so an event is marked delivered only after the harness got it.
// A closed pipe also emits "error" on stdout, which with no listener would crash the run before the
// rejection is handled; the rejection is what reports it.
function writeLine(line: string): Promise<void> {
  if (process.stdout.listenerCount("error") === 0) process.stdout.on("error", () => {});
  return new Promise((resolve, reject) => process.stdout.write(`${line}\n`, (error) => (error ? reject(error) : resolve())));
}

function buildLocalPorts(inbotsDir: string, debug: DebugLog, file: SecretStore): LocalPorts {
  return {
    inbox: createFolderAgentInbox({ root: join(inbotsDir, "agents"), debug }),
    lock: createFileListenerLock({ dir: inbotsDir, debug }),
    signingSecrets: file,
  };
}

// Signal 0 checks the process exists without touching it; EPERM means it exists but isn't ours. Works on
// Windows too. ponytail: pid liveness only; a reused pid keeps the wait going to its deadline (the plugin's
// waiter checks its owner every 5 s anyway).
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
