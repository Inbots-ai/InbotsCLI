// inbots listen: receive every set-up agent's events on this machine until stopped. Core runs the whole
// order (lock, servers, webhooks on and off); this prints what it did. Everything human goes to stderr; with
// --json, stdout carries one started and one stopped line.
import { parseArgs } from "node:util";
import { listen, type EventOutcome, type ListenPorts, type ListenResult, type ListenServers, type WebhookChange } from "../../../../../core/networking/listen.ts";
import { errorMessage, isAbortError } from "../../../../../core/caught-error.ts";
import type { Agent } from "../../../../../ports/agent.ts";
import type { DebugLog } from "../../../../../ports/debug-log.ts";
import type { ListenerInfo } from "../../../../../ports/listener-lock.ts";
import type { Command, Io } from "../../command-dispatch.ts";
import { damagedAgentsText, setUpCommand, typedCommand, writeCommandFailure, writeFailure } from "../../failure-output.ts";
import type { StopSignals } from "../../stop-signals.ts";
import { escapeControlCharacters, formatTable } from "../../table-output.ts";

const USAGE = "Usage: inbots listen --url <public url> [--port <port>] [--force] [--json]";
const DEFAULT_PORT = 7777;
// The label for an event whose agent has no name here: not set up, or its agent.json unreadable.
const UNNAMED_AGENT_LABEL = "an agent";
const LEFT_ALONE = "left alone: it now points elsewhere or was removed";

export type ListenCommandDeps = {
  ports: () => ListenPorts;
  servers: ListenServers;
  signals: StopSignals;
  now: () => Date; // event-line times
  debug: DebugLog;
};

type Run = { url: string; port: number; json: boolean };

export function createListenCommand(deps: ListenCommandDeps): Command {
  return {
    summary: "Receive your agents' messages on this machine",
    usage: USAGE,
    options: [
      { flags: "--url <url>", description: "The public URL your tunnel forwards to this machine" },
      { flags: "--port <port>", description: `The local port the tunnel forwards to (default ${DEFAULT_PORT})` },
      { flags: "--force", description: "Stop a listener already running here first" },
      { flags: "--json", description: "Print started and stopped as JSON lines" },
    ],
    example: "inbots listen --url https://abc.ngrok.app",
    async run(args, io, signal) {
      const { values } = parseArgs({
        args,
        options: { url: { type: "string" }, port: { type: "string" }, force: { type: "boolean", default: false }, json: { type: "boolean", default: false } },
        allowPositionals: false,
        strict: true,
      });
      // Digits only: Number() alone takes "0x50", "1e3" and " 80 ".
      const port = values.port === undefined ? DEFAULT_PORT : /^\d+$/.test(values.port) ? Number(values.port) : Number.NaN;
      const usageError =
        values.url === undefined ? "inbots listen needs --url, the public URL of your tunnel."
        : !isPublicUrl(values.url) ? "--url must be a full URL such as https://abc.ngrok.app, with no ?query or #fragment."
        : !Number.isInteger(port) || port < 1 || port > 65535 ? "--port must be a number from 1 to 65535."
        : undefined;
      if (usageError !== undefined || values.url === undefined) {
        io.writeErr(`${usageError}\n\n${USAGE}\n`);
        return 2;
      }
      const run: Run = { url: values.url, port, json: values.json };

      const labels = new Map<string, string>(); // agent id → "Workspace · name", from the start table
      let width = UNNAMED_AGENT_LABEL.length;
      let started = false;
      let result: ListenResult;
      try {
        result = await listen(
          deps.ports(),
          {
            url: run.url,
            port,
            force: values.force,
            servers: deps.servers,
            onStarted: ({ listener, webhooks }) => {
              started = true;
              for (const change of webhooks) if ("agent" in change) labels.set(change.agent.id, label(change.agent));
              width = Math.max(width, ...[...labels.values()].map((text) => text.length));
              writeStarted(io, run, listener, webhooks);
              deps.signals.warnOnQuit(
                `Quitting without turning the webhooks off. Inbots keeps sending to ${run.url} until you start the listener again.\n`,
              );
              deps.signals.ignoreBrokenPipeAfterHangup();
            },
            onEvent: (agentId, outcome) => {
              const line = eventLine(agentId, outcome, labels);
              if (line !== undefined) io.writeErr(`${deps.now().toTimeString().slice(0, 8)}  ${line[0].padEnd(width)}   ${line[1]}\n`);
            },
          },
          signal,
        );
      } catch (error) {
        if (isAbortError(error)) throw error;
        deps.debug("listen.start_failed", { reason: errorMessage(error) });
        return writeCommandFailure(io, run.json, {
          reason: "failed",
          headline: started ? "The listener stopped on an unexpected error." : "Couldn't start the listener on this machine.",
          recovery: { label: "To see why, run:", command: `INBOTS_DEBUG=1 ${listenAgainCommand(run)}` },
        });
      }
      return report(result, run, io);
    },
  };
}

function report(result: ListenResult, run: Run, io: Io): number {
  if (!result.ok) {
    const { failure } = result;
    switch (failure.type) {
      case "not_signed_in":
        return writeFailure(io, { status: "not_signed_in" }, { json: run.json, retryCommand: listenAgainCommand(run) });
      case "sign_in_unreadable":
        return writeFailure(io, { status: "sign_in_unreadable", reason: failure.reason }, { json: run.json, retryCommand: listenAgainCommand(run) });
      case "already_running": {
        const { url, port, startedAt } = failure.holder;
        return writeCommandFailure(io, run.json, {
          reason: "already_running",
          headline: `A listener is already running on this machine (${url}, port ${port}, since ${clock(new Date(startedAt))}).`,
          recovery: { label: "To replace it, run:", command: `${listenAgainCommand(run)} --force` },
        });
      }
      case "port_in_use":
        return writeCommandFailure(io, run.json, {
          reason: "port_in_use",
          headline: `Port ${failure.port} is already in use by another program.`,
          recovery: {
            label: "To use another port (point your tunnel at it too), run:",
            command: `${typedCommand("inbots listen", ["--url", run.url])} --port <other port>`,
          },
        });
    }
  }

  const { by, webhooks } = result;
  const notOff = webhooks.flatMap((change) => ("agent" in change && change.result === "failed" ? [change.agent.username] : []));
  const damaged = webhooks.flatMap((change) => ("unreadable" in change ? [change.unreadable.id] : []));
  if (run.json) {
    io.writeOut(`${JSON.stringify({ event: "stopped", by, webhooks: webhooks.map(jsonChange) })}\n`);
    return notOff.length > 0 || damaged.length > 0 ? 1 : 0;
  }
  const rows = webhooks.flatMap((change) =>
    "agent" in change ? [row(change.agent, change.result === "off" ? "off" : change.result === "skipped" ? LEFT_ALONE : `not off: ${change.reason ?? ""}`)] : [],
  );
  let text = "\nStopping: turning webhooks off\n";
  if (rows.length > 0) text += formatTable(["WORKSPACE", "AGENT", "WEBHOOK"], rows);
  if (damaged.length > 0) text += `\n${damagedAgentsText(damaged)}`;
  text += by === "stop_request" ? "\nStopped by inbots listen --force from another terminal.\n" : "\nStopped.\n";
  if (notOff.length > 0) {
    text +=
      `\nCouldn't turn the webhook off for ${notOff.join(", ")}. Inbots keeps sending to this URL until it gives up.\n\n` +
      `To fix it, start the listener and stop it again:\n  ${listenAgainCommand(run)}\n`;
  }
  io.writeErr(text);
  return notOff.length > 0 || damaged.length > 0 ? 1 : 0;
}

function writeStarted(io: Io, run: Run, listener: ListenerInfo, webhooks: WebhookChange[]): void {
  if (run.json) {
    const { url, port, pid } = listener;
    io.writeOut(`${JSON.stringify({ event: "started", url, port, pid, webhooks: webhooks.map(jsonChange) })}\n`);
    return;
  }
  const rows = webhooks.flatMap((change) => ("agent" in change ? [row(change.agent, change.result === "on" ? "on" : `not on: ${change.reason ?? ""}`)] : []));
  const damaged = webhooks.flatMap((change) => ("unreadable" in change ? [change.unreadable.id] : []));
  let text = `Listening at ${listener.url} (port ${listener.port}). Keep this terminal open; Ctrl-C stops it.\n\nAgent webhooks\n`;
  if (rows.length > 0) text += formatTable(["WORKSPACE", "AGENT", "WEBHOOK"], rows);
  if (damaged.length > 0) text += `${rows.length > 0 ? "\n" : ""}${damagedAgentsText(damaged)}`;
  if (rows.length === 0 && damaged.length === 0) {
    text += `No agents are set up on this machine yet. Set one up while this runs:\n  ${setUpCommand("<id>")}\n`;
  }
  io.writeErr(`${text}\nEvents\n`);
}

// [label, text], or undefined for a duplicate, which prints nothing: the first delivery already did.
function eventLine(agentId: string, outcome: EventOutcome, labels: Map<string, string>): [string, string] | undefined {
  const damaged = `refused: its settings on this machine are damaged; run ${setUpCommand(agentId)}`;
  switch (outcome.status) {
    case "duplicate":
      return undefined;
    case "accepted":
      return [label(outcome.agent), "message received"];
    case "bad_signature":
      return [label(outcome.agent), "refused: it didn't come from Inbots (wrong signature)"];
    case "secret_missing":
      return [label(outcome.agent), damaged];
    case "agent_unreadable":
      return [UNNAMED_AGENT_LABEL, damaged];
    case "unknown_agent":
      return [UNNAMED_AGENT_LABEL, "refused: it isn't set up on this machine"];
    case "failed":
      return [labels.get(agentId) ?? UNNAMED_AGENT_LABEL, "couldn't save it on this machine; Inbots will retry"];
  }
}

function jsonChange(change: WebhookChange): object {
  if ("unreadable" in change) return { agentId: change.unreadable.id, result: change.result, reason: change.reason };
  const { id, username, workspace } = change.agent;
  return { agent: { id, username, workspace: { id: workspace.id, name: workspace.name } }, result: change.result, ...(change.reason === undefined ? {} : { reason: change.reason }) };
}

function row(agent: Agent, webhook: string): string[] {
  return [agent.workspace.name, agent.username, webhook];
}

function label(agent: Agent): string {
  // Names come from the server and go straight to the terminal here, so they're escaped as the tables do.
  return escapeControlCharacters(`${agent.workspace.name} · ${agent.username}`);
}

function listenAgainCommand(run: Run): string {
  return typedCommand("inbots listen", ["--url", run.url, "--port", String(run.port)]);
}

function clock(date: Date): string {
  return date.toTimeString().slice(0, 5);
}

function isPublicUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (url.protocol === "https:" || url.protocol === "http:") && url.search === "" && url.hash === "" && !text.includes("?") && !text.includes("#");
}
