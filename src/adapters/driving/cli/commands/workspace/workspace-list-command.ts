// inbots workspace list: the signed-in user's workspaces as a NAME / ID / ROLE table, or with --json a
// bare array.
import { parseArgs } from "node:util";
import type { ReadOnlyCorePorts } from "../../../../../core/core-ports.ts";
import { listWorkspaces, type ListWorkspacesOutcome } from "../../../../../core/workspace/list-workspaces.ts";
import type { Workspace } from "../../../../../ports/inbots-api.ts";
import type { Command } from "../../command-dispatch.ts";
import { writeFailure, type SharedFailure } from "../../failure-output.ts";
import { formatTable } from "../../table-output.ts";

const COMMAND = "inbots workspace list";
const EMPTY_TEXT = "You're not in any workspace. Create one in the Inbots dashboard.\n";

export function createWorkspaceListCommand(deps: { ports: () => ReadOnlyCorePorts }): Command {
  return {
    summary: "List the workspaces you belong to",
    usage: "Usage: inbots workspace list [options]",
    options: [{ flags: "--json", description: "Print the workspaces as JSON" }],
    example: COMMAND,
    async run(args, io, signal) {
      const { values } = parseArgs({ args, options: { json: { type: "boolean", default: false } }, allowPositionals: false, strict: true });
      const json = values.json;
      const outcome = await listWorkspaces(deps.ports(), signal);
      if (outcome.status !== "listed") return writeFailure(io, sharedFailure(outcome), { json, retryCommand: COMMAND });
      if (json) {
        // A fixed shape the CLI owns, whatever else the server adds later.
        io.writeOut(`${JSON.stringify(outcome.workspaces.map(({ id, name, role }) => ({ id, name, role })), null, 2)}\n`);
      } else if (outcome.workspaces.length === 0) {
        io.writeErr(EMPTY_TEXT);
      } else {
        io.writeOut(workspaceTable(outcome.workspaces));
      }
      return 0;
    },
  };
}

function sharedFailure(outcome: Exclude<ListWorkspacesOutcome, { status: "listed" }>): SharedFailure {
  if (outcome.status !== "failed") return outcome;
  const { type, reason } = outcome.failure;
  // Only createAgent returns outcome_unknown; listing changes nothing, so a lost answer is just unavailable.
  return { status: "failed", failure: { type: type === "outcome_unknown" ? "unavailable" : type, reason } };
}

function workspaceTable(workspaces: Workspace[]): string {
  return formatTable(["NAME", "ID", "ROLE"], workspaces.map(({ name, id, role }) => [name, id, role]));
}
