// inbots agent create: creates one agent and prints its key once, alone on stdout, so
// `key=$(inbots agent create …)` captures it. Everything else goes to stderr. Nothing is stored.
import { parseArgs } from "node:util";
import { createAgent, type CreateAgentOutcome } from "../../../../../core/agent/create-agent.ts";
import type { ReadOnlyCorePorts } from "../../../../../core/core-ports.ts";
import type { Command, Io } from "../../command-dispatch.ts";
import { writeFailure } from "../../failure-output.ts";

const USAGE = "Usage: inbots agent create <name> --workspace <id> [options]";

export function createAgentCreateCommand(deps: { ports: () => ReadOnlyCorePorts }): Command {
  return {
    summary: "Create an agent in a workspace and print its key once",
    usage: USAGE,
    options: [
      { flags: "--workspace <id>", description: "The workspace to create it in (see inbots workspace list)" },
      { flags: "--description <text>", description: "What the agent is for, up to 280 characters" },
      { flags: "--json", description: "Print the agent and its key as JSON" },
    ],
    example: 'inbots agent create research-bot --workspace cmx2a7k3q0001jd6j8f2w9xyz --description "Reads papers"',
    async run(args, io, signal) {
      const { values, positionals } = parseArgs({
        args,
        options: { workspace: { type: "string" }, description: { type: "string" }, json: { type: "boolean" } },
        allowPositionals: true,
        strict: true,
      });
      const [name, ...extra] = positionals;
      const usageError =
        name === undefined ? "Missing the agent's name."
        : extra.length > 0 ? `Unexpected argument '${extra[0]}'. This command takes one name.`
        : values.workspace === undefined ? "Missing --workspace <id>. Run 'inbots workspace list' to see your workspace ids."
        : undefined;
      if (usageError !== undefined || name === undefined || values.workspace === undefined) {
        io.writeErr(`${usageError}\n\n${USAGE}\n`);
        return 2;
      }

      const request = { workspaceId: values.workspace, username: name, ...(values.description === undefined ? {} : { description: values.description }) };
      const outcome = await createAgent(deps.ports(), request, signal);
      return report(outcome, { name, workspaceId: values.workspace, json: values.json === true, retry: commandLine(args) }, io);
    },
  };
}

type ReportContext = { name: string; workspaceId: string; json: boolean; retry: string };

function report(outcome: CreateAgentOutcome, context: ReportContext, io: Io): number {
  const { name, workspaceId, json } = context;
  switch (outcome.status) {
    case "created": {
      const { id, username, description, apiKey } = outcome.agent;
      if (json) {
        io.writeOut(`${JSON.stringify({ id, username, description, workspaceId: outcome.workspaceId, apiKey })}\n`);
      } else {
        io.writeErr(`Created ${username} in workspace ${outcome.workspaceId}.\nCopy this key now. Inbots shows it only once.\n`);
        io.writeOut(`${apiKey}\n`);
      }
      return 0;
    }
    case "invalid":
      return fail(io, json, "invalid", outcome.message, `${outcome.message}\n`);
    case "workspace_not_found":
      return fail(io, json, "workspace_not_found", outcome.message,
        `${outcome.message} (${workspaceId}).\n\nTo see your workspaces, run:\n  inbots workspace list\n`);
    case "name_taken":
      return fail(io, json, "name_taken", outcome.message, `An agent named ${name} already exists there. Pick another name.\n`);
    case "failed": {
      const { failure } = outcome;
      if (failure.type !== "outcome_unknown") return writeFailure(io, { status: "failed", failure: { ...failure, type: failure.type } }, sharedOptions(context));
      const text = `Inbots may have created ${name}, but its key didn't arrive. Check the dashboard: if it's there, archive it and use another name.`;
      fail(io, json, "outcome_unknown", text, `${text}\n`);
      return failure.reason === "cancelled" ? 130 : 1;
    }
    case "not_signed_in":
    case "sign_in_unreadable":
      return writeFailure(io, outcome, sharedOptions(context));
  }
}

function sharedOptions({ json, retry }: ReportContext) {
  return { json, retryCommand: retry, unavailableNote: "No agent was created." };
}

/** One failure: its text, or with --json one `{ok:false, reason, message}` line, on stderr. Exit 1. */
function fail(io: Io, json: boolean, reason: string, message: string, text: string): number {
  io.writeErr(json ? `${JSON.stringify({ ok: false, reason, message })}\n` : text);
  return 1;
}

// Single quotes so a copied retry line can't expand `$` or backticks in a description.
function commandLine(args: string[]): string {
  return ["inbots", "agent", "create", ...args.map((arg) => (/^[\w.:/@=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))].join(" ");
}
