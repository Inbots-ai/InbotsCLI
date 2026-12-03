// inbots listen status: whether a listener runs here, what it last did, and how many events wait for each
// agent. Reads only this machine. Exits 1 when stopped, so a script can test it.
import { parseArgs } from "node:util";
import { errorMessage, isAbortError } from "../../../../../core/caught-error.ts";
import { listenStatus, type ListenStatus, type ListenStatusPorts } from "../../../../../core/networking/listen-status.ts";
import type { Command, Io } from "../../command-dispatch.ts";
import { damagedAgentsText, setUpCommand, writeCommandFailure } from "../../failure-output.ts";
import { formatTable } from "../../table-output.ts";

const USAGE = "Usage: inbots listen status [--json]";

export type ListenStatusCommandDeps = { ports: () => ListenStatusPorts };

export function createListenStatusCommand(deps: ListenStatusCommandDeps): Command {
  return {
    summary: "Show whether the listener runs and what waits for each agent",
    usage: USAGE,
    options: [{ flags: "--json", description: "Print the status as JSON" }],
    example: "inbots listen status",
    async run(args, io, signal) {
      const { values } = parseArgs({ args, options: { json: { type: "boolean", default: false } }, allowPositionals: false, strict: true });
      const ports = deps.ports();
      let status: ListenStatus;
      try {
        status = await listenStatus(ports, signal);
      } catch (error) {
        if (isAbortError(error)) throw error;
        ports.debug("listen.status_failed", { reason: errorMessage(error) });
        return writeCommandFailure(io, values.json, {
          reason: "failed",
          headline: "Can't read the listener's state on this machine.",
          recovery: { label: "To see why, run:", command: "INBOTS_DEBUG=1 inbots listen status" },
        });
      }
      if (values.json) writeJson(io, status);
      else writeText(io, status);
      return status.status === "running" ? 0 : 1;
    },
  };
}

function writeText(io: Io, status: ListenStatus): void {
  const { activity, agents } = status;
  let text =
    status.status === "running"
      ? `Running at ${status.listener.url} (port ${status.listener.port}) since ${clock(status.listener.startedAt)}, process ${status.listener.pid}.\n`
      : "Not running.\n";
  text += `Last event: ${activity.lastEventAt === undefined ? "none yet" : clock(activity.lastEventAt)}.\n`;
  if (activity.lastError !== undefined) text += `Last error: ${clock(activity.lastError.at)}, ${activity.lastError.message.replace(/\.$/, "")}.\n`;
  if (agents.length > 0) {
    const rows = agents.map(({ agent, unread }) => [agent.workspace.name, agent.username, `${unread} ${unread === 1 ? "event" : "events"}`]);
    text += `\n${formatTable(["WORKSPACE", "AGENT", "WAITING FOR THE AGENT"], rows)}`;
  } else {
    text += "\nNo agents are set up on this machine.\n";
  }
  io.writeOut(text);
  if (agents.length === 0) io.writeErr(`\nTo set one up, run:\n  ${setUpCommand("<id>")}\n`);
  // A missing secret while running refuses every event, so it gets the same fix as an unreadable agent.json.
  const damaged = damagedAgentsText([...status.unreadable.map(({ id }) => id), ...agents.filter((a) => a.damaged).map(({ agent }) => agent.id)]);
  if (damaged !== "") io.writeErr(`\n${damaged}`);
}

function writeJson(io: Io, status: ListenStatus): void {
  const { activity } = status;
  const json = {
    status: status.status,
    ...(status.status === "running"
      ? { listener: { url: status.listener.url, port: status.listener.port, pid: status.listener.pid, startedAt: status.listener.startedAt } }
      : {}),
    activity: {
      ...(activity.lastEventAt === undefined ? {} : { lastEventAt: activity.lastEventAt }),
      ...(activity.lastError === undefined ? {} : { lastError: { at: activity.lastError.at, message: activity.lastError.message } }),
    },
    agents: status.agents.map(({ agent: { id, username, workspace }, unread, damaged }) => ({
      id,
      username,
      workspace: { id: workspace.id, name: workspace.name },
      unread,
      damaged,
    })),
    // Named as in agent list --json; the path stays in debug.
    damaged: status.unreadable.map(({ id, reason }) => ({ id, reason })),
  };
  io.writeOut(`${JSON.stringify(json)}\n`);
}

function clock(iso: string): string {
  return new Date(iso).toTimeString().slice(0, 5);
}
