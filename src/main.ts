// The one place that knows every part: it builds the adapters, fills the command
// table and hands both to dispatch. Later steps add their commands here.
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pkg from "../package.json" with { type: "json" };
import { createHttpInbotsApi } from "./adapters/driven/http-inbots-api.ts";
import { createFileSecretStore } from "./adapters/driven/secret-store/file-secret-store.ts";
import { createKeychainSecretStore } from "./adapters/driven/secret-store/keychain-secret-store.ts";
import { createSecretStorePicker } from "./adapters/driven/secret-store/secret-store-picker.ts";
import { createStderrDebugLog, NO_DEBUG } from "./adapters/driven/stderr-debug-log.ts";
import { dispatch, type Command, type CommandGroup, type Io } from "./adapters/driving/cli/command-dispatch.ts";
import { createAgentCreateCommand } from "./adapters/driving/cli/commands/agent/agent-create-command.ts";
import { createAuthLoginCommand } from "./adapters/driving/cli/commands/auth/auth-login-command.ts";
import { createAuthLogoutCommand } from "./adapters/driving/cli/commands/auth/auth-logout-command.ts";
import { createWorkspaceListCommand } from "./adapters/driving/cli/commands/workspace/workspace-list-command.ts";
import { canOpenBrowser, openInBrowser } from "./adapters/driving/cli/open-in-browser.ts";
import type { CorePorts } from "./core/core-ports.ts";
import type { DebugLog } from "./ports/debug-log.ts";

const PRODUCTION_API_URL = "https://www.inbots.co";

export async function main(argv: string[], io: Io): Promise<number> {
  // One controller for the whole run. After the first Ctrl-C the listener is gone,
  // so a second Ctrl-C gets Node's default and ends the process at once.
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());

  const debug = process.env.INBOTS_DEBUG === "1" ? createStderrDebugLog(io.writeErr, () => new Date()) : NO_DEBUG;
  // Built on first use, so help and --version never load the keychain.
  let corePorts: CorePorts | undefined;
  const ports = () => (corePorts ??= buildCorePorts(io, debug));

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
      summary: "Create agents for your workspaces",
      subcommands: { create: createAgentCreateCommand({ ports }) },
    },
  };
  return dispatch(commands, argv, io, controller.signal, debug);
}

function buildCorePorts(io: Io, debug: DebugLog): CorePorts {
  const platform = process.platform;
  const warn = io.writeErr;
  const keychain = createKeychainSecretStore({ platform, debug });
  const file = createFileSecretStore({ path: join(homedir(), ".inbots", "credentials.json"), platform, warn, debug });
  return {
    api: createHttpInbotsApi({
      baseUrl: process.env.INBOTS_API_URL || PRODUCTION_API_URL,
      userAgent: `inbots-cli/${pkg.version} (${platform}; node ${process.versions.node})`,
      debug,
    }),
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

