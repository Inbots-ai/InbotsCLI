// inbots agent setup: sets one agent up on this machine, so its messages reach the listener. Works with no
// listener running. With --new-key, the new key goes alone to stdout, so `key=$(inbots agent setup …)`
// captures it; everything else goes to stderr.
import { parseArgs } from "node:util";
import { setUpAgent, type SetUpAgentOutcome, type SetUpAgentPorts } from "../../../../../core/agent/set-up-agent.ts";
import type { Agent } from "../../../../../ports/agent.ts";
import type { Command, Io } from "../../command-dispatch.ts";
import { setUpCommand, toSharedFailure, typedCommand, writeCommandFailure, writeFailure, type CommandFailure } from "../../failure-output.ts";

const USAGE = "Usage: inbots agent setup --agent <id> [options]";

export function createAgentSetupCommand(deps: { ports: () => SetUpAgentPorts }): Command {
  return {
    summary: "Set an agent up on this machine, so its messages reach the listener",
    usage: USAGE,
    options: [
      { flags: "--agent <id>", description: "The agent to set up (see inbots agent list)" },
      { flags: "--new-key", description: "Also make a new API key; the old one stops working" },
      { flags: "--json", description: "Print the result as JSON" },
    ],
    example: "inbots agent setup --agent cmx9f2k7q0003jd6j1a2b3c4d",
    async run(args, io, signal) {
      const { values } = parseArgs({
        args,
        options: { agent: { type: "string" }, "new-key": { type: "boolean", default: false }, json: { type: "boolean", default: false } },
        allowPositionals: false,
        strict: true,
      });
      const { agent: agentId, "new-key": newKey, json } = values;
      if (agentId === undefined) {
        io.writeErr(`Missing --agent <id>. Run 'inbots agent list --workspace <id>' to see your agents' ids.\n\n${USAGE}\n`);
        return 2;
      }
      const outcome = await setUpAgent(deps.ports(), { agentId, newKey }, signal);
      return report(outcome, { agentId, json, retry: typedCommand("inbots agent setup", args), cancelled: signal.aborted }, io);
    },
  };
}

type ReportContext = { agentId: string; json: boolean; retry: string; cancelled: boolean };

function report(outcome: SetUpAgentOutcome, context: ReportContext, io: Io): number {
  const { json, retry } = context;
  const again = { label: "To try again, run:", command: retry };
  const fail = (step: string, headline: string, recovery?: CommandFailure["recovery"]) =>
    writeCommandFailure(io, json, { reason: step === "" ? outcome.status : `${outcome.status}:${step}`, headline, ...(recovery === undefined ? {} : { recovery }) });

  switch (outcome.status) {
    case "set_up":
      return reportSetUp(outcome, json, io);
    case "not_signed_in":
    case "sign_in_unreadable":
      return writeFailure(io, outcome, { json, retryCommand: retry });
    case "not_found": {
      if (outcome.step === "find") {
        return fail("find", "None of your workspaces has an agent with that id.", { label: "To see your workspaces, run:", command: "inbots workspace list" });
      }
      const { username } = outcome.agent;
      return fail(
        outcome.step,
        outcome.step === "webhook" ? `${username} was removed from Inbots while it was being set up.` : `${username} was removed from Inbots before a new key was made.`,
      );
    }
    case "archived":
      return fail("", `${named(outcome.agent)} is archived. Restore it on the dashboard first.`, { label: "Then set it up again:", command: retry });
    case "refused": {
      const { username } = outcome.agent;
      return fail(
        outcome.step,
        outcome.step === "webhook"
          ? `Inbots refused ${username}'s webhook (${outcome.message}). Its key is unchanged.`
          : // The webhook may not be on (no listener), so this says only what is true either way.
            `Inbots refused a new key for ${username} (${outcome.message}). It's set up here and its old key still works.`,
        again,
      );
    }
    case "not_saved": {
      const { username } = outcome.agent;
      return fail(
        outcome.step,
        outcome.step === "inbox"
          ? `Couldn't save ${username} on this machine (${outcome.reason}). Nothing on Inbots changed.`
          : `Couldn't save ${username}'s signing secret on this machine (${outcome.reason}). Its messages fail at the listener until it's saved.`,
        again,
      );
    }
    case "key_outcome_unknown": {
      const code = fail(
        "",
        `Inbots may have made a new key for ${outcome.agent.username}, but it didn't arrive. Its old key may have stopped working.`,
        { label: "To get a working key, run:", command: setUpCommand(context.agentId, true) },
      );
      return context.cancelled ? 130 : code;
    }
    case "failed": {
      const changeNote =
        outcome.step === "find" ? "Nothing was changed."
        : outcome.step === "webhook" ? `${outcome.agent.username} is saved here, but its webhook may not be on. Its key is unchanged.`
        : "It's set up here and its old key still works.";
      // The --json reason is the failure's type, as in every command; the note says which step it was.
      return writeFailure(io, toSharedFailure(outcome), { json, retryCommand: retry, changeNote });
    }
  }
}

function reportSetUp(outcome: Extract<SetUpAgentOutcome, { status: "set_up" }>, json: boolean, io: Io): 0 {
  const { agent, webhook, listenerUrl, apiKey } = outcome;
  if (json) {
    const { id, username, description, workspace } = agent;
    // The same agent shape as agent create --json, so one parser reads both.
    io.writeOut(`${JSON.stringify({ agent: { id, username, description, workspace }, webhook, ...(listenerUrl === undefined ? {} : { listenerUrl }), ...(apiKey === undefined ? {} : { apiKey }) })}\n`);
    return 0;
  }
  const done = `Set up ${named(agent)} on this machine.`;
  io.writeErr(
    listenerUrl !== undefined
      ? `${done} The listener at ${listenerUrl} now receives its messages.\n`
      : `${done} Its messages wait in Inbots until a listener runs.\n\nTo start one, run:\n  inbots listen --url <your public url>\n`,
  );
  if (apiKey !== undefined) {
    io.writeErr(`${agent.username}'s old key has stopped working. Copy this new key now: Inbots shows it only once. Put it in the agent's MCP settings as its API key.\n`);
    io.writeOut(`${apiKey}\n`);
  }
  return 0;
}

function named(agent: Agent): string {
  return `${agent.username} (${agent.workspace.name})`;
}
