// inbots agent list: one workspace's agents as a table, each marked with whether it is set up on this
// machine. Agents whose settings here are damaged get the fix block on stderr; --json carries them instead.
import { parseArgs } from "node:util";
import { listAgents, type AgentRow, type ListAgentsPorts } from "../../../../../core/agent/list-agents.ts";
import type { Command } from "../../command-dispatch.ts";
import { damagedAgentsText, toSharedFailure, typedCommand, writeCommandFailure, writeFailure } from "../../failure-output.ts";
import { formatTable } from "../../table-output.ts";

const USAGE = "Usage: inbots agent list --workspace <id> [options]";
// The table's words; --json uses machine words, so a wording change here can't break a script.
const SET_UP_HERE: Record<AgentRow["here"], string> = { set_up: "yes", not_set_up: "no", unreadable: "damaged" };
const SET_UP_HERE_JSON: Record<AgentRow["here"], string> = { set_up: "set_up", not_set_up: "not_set_up", unreadable: "damaged" };

export function createAgentListCommand(deps: { ports: () => ListAgentsPorts }): Command {
  return {
    summary: "List a workspace's agents and which are set up on this machine",
    usage: USAGE,
    options: [
      { flags: "--workspace <id>", description: "The workspace to list (see inbots workspace list)" },
      { flags: "--json", description: "Print the agents as JSON" },
    ],
    example: "inbots agent list --workspace cmx2a7k3q0001jd6j8f2w9xyz",
    async run(args, io, signal) {
      const { values } = parseArgs({ args, options: { workspace: { type: "string" }, json: { type: "boolean", default: false } }, allowPositionals: false, strict: true });
      const { workspace: workspaceId, json } = values;
      if (workspaceId === undefined) {
        io.writeErr(`Missing --workspace <id>. Run 'inbots workspace list' to see your workspace ids.\n\n${USAGE}\n`);
        return 2;
      }

      const outcome = await listAgents(deps.ports(), workspaceId, signal);
      if (outcome.status === "workspace_not_found") {
        return writeCommandFailure(io, json, {
          reason: "workspace_not_found",
          headline: "You're not in that workspace.",
          recovery: { label: "To see your workspaces, run:", command: "inbots workspace list" },
        });
      }
      if (outcome.status !== "listed") return writeFailure(io, toSharedFailure(outcome), { json, retryCommand: typedCommand("inbots agent list", args) });

      const { workspace, agents, unreadable } = outcome;
      if (json) {
        // A fixed shape the CLI owns; a damaged agent's path stays in debug.
        const rows = agents.map(({ agent: { id, username, description }, here }) => ({ id, username, description, setUpHere: SET_UP_HERE_JSON[here] }));
        io.writeOut(`${JSON.stringify({ workspace, agents: rows, damaged: unreadable.map(({ id, reason }) => ({ id, reason })) })}\n`);
        return 0;
      }
      if (agents.length === 0) {
        io.writeErr(`${workspace.name} has no agents yet.\n\nTo create one, run:\n  inbots agent create --name <name> --workspace ${workspace.id}\n`);
      } else {
        const rows = agents.map(({ agent, here }) => [workspace.name, agent.username, SET_UP_HERE[here], agent.id]);
        io.writeOut(formatTable(["WORKSPACE", "AGENT", "SET UP HERE", "ID"], rows));
      }
      const damaged = damagedAgentsText(unreadable.map(({ id }) => id));
      if (damaged !== "") io.writeErr(`${agents.length === 0 ? "\n" : ""}${damaged}`);
      return 0;
    },
  };
}
