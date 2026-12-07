// inbots agent events: what the harness's hook runs. Prints this agent's unread events, one JSON line each,
// on stdout, and marks message events delivered with the agent's own key. Never signs in: its ports carry no
// secret store, so it can't load the keychain or read the CLI sign-in (F-2).
//
// Without --wait it returns at once, as it always has, so a harness can poll it. --wait first blocks until
// there is an event (or the deadline, or --while-pid's process is gone), then does exactly the same.
import { parseArgs } from "node:util";
import { dequeueAgentEvents, type DequeueAgentEventsPorts, type NotMarked } from "../../../../../core/harness/dequeue-agent-events.ts";
import { waitForAgentEvents, type WaitForAgentEventsPorts } from "../../../../../core/harness/wait-for-agent-events.ts";
import type { Command, Io } from "../../command-dispatch.ts";
import { setUpCommand, writeCommandFailure } from "../../failure-output.ts";

const USAGE = "Usage: inbots agent events --agent <id> [--wait <seconds> [--while-pid <pid>]]";

export function createAgentEventsCommand(deps: {
  ports: () => DequeueAgentEventsPorts;
  waitPorts: () => WaitForAgentEventsPorts; // built only with --wait, so the plain command builds nothing new
  agentKey: () => string | undefined; // main: INBOTS_AGENT_KEY
  show: (line: string) => Promise<void>; // one line to stdout; resolves once written, rejects if the write fails
}): Command {
  return {
    summary: "Print an agent's new events for its harness and mark them delivered",
    usage: USAGE,
    options: [
      { flags: "--agent <id>", description: "The agent whose events to print (see inbots agent list)" },
      { flags: "--wait <seconds>", description: "Wait up to this long for an event first; prints nothing if none comes" },
      { flags: "--while-pid <pid>", description: "With --wait: stop waiting once this process is gone" },
    ],
    example: "INBOTS_AGENT_KEY=… inbots agent events --agent cmx9f2k7q0003jd6j1a2b3c4d",
    async run(args, io, signal) {
      const { values } = parseArgs({
        args,
        options: { agent: { type: "string" }, wait: { type: "string" }, "while-pid": { type: "string" } },
        allowPositionals: false,
        strict: true,
      });
      const agentId = values.agent;
      const seconds = positiveInteger(values.wait);
      const whilePid = positiveInteger(values["while-pid"]);
      const usageError =
        agentId === undefined ? "Missing --agent <id>."
        : Number.isNaN(seconds) ? "--wait must be a whole number of seconds, 1 or more."
        : Number.isNaN(whilePid) ? "--while-pid must be a process id, 1 or more."
        : whilePid !== undefined && seconds === undefined ? "--while-pid only works with --wait."
        : undefined;
      if (usageError !== undefined || agentId === undefined) {
        io.writeErr(`${usageError}\n\n${USAGE}\n`);
        return 2;
      }

      if (seconds !== undefined) {
        const waited = await waitForAgentEvents(deps.waitPorts(), { agentId, seconds, whilePid }, signal);
        if (waited.status !== "ready") return 0;
      }

      const ports = deps.ports();
      // A failed write rejects inside core, which can't tell it from any other throw; this marks it as ours.
      let showFailure: unknown;
      const show = (line: string) =>
        deps.show(line).catch((error: unknown) => {
          showFailure = error;
          throw error;
        });
      let outcome;
      try {
        outcome = await dequeueAgentEvents(ports, { agentId, agentKey: deps.agentKey() }, show, signal);
      } catch (error) {
        if (showFailure !== error) throw error;
        ports.debug("events.show_failed", { agent_id: agentId, code: codeOf(error) ?? "none" });
        io.writeErr("The harness stopped reading, so the rest of the events wait for the next check.\n");
        return 1;
      }

      switch (outcome.status) {
        case "not_set_up":
          return writeCommandFailure(io, false, {
            reason: "not_set_up",
            headline: "This agent isn't set up on this machine.",
            recovery: { label: "To set it up, run:", command: setUpCommand(agentId) },
          });
        case "damaged":
          return writeCommandFailure(io, false, {
            reason: "damaged",
            headline: "This agent's settings on this machine are damaged.",
            recovery: { label: "To fix it, set it up again:", command: setUpCommand(agentId) },
          });
        case "done":
          writeWarnings(io, outcome.agent.username, agentId, outcome.notMarked);
          return 0;
      }
    },
  };
}

// One block per reason, the count given once, so ten unmarked messages are one warning, not ten.
function writeWarnings(io: Io, name: string, agentId: string, notMarked: NotMarked[]): void {
  const blocks: string[] = [];
  const count = (reason: NotMarked["reason"]) => notMarked.filter((entry) => entry.reason === reason).length;

  const noKey = count("no_agent_key");
  if (noKey > 0) {
    blocks.push(`INBOTS_AGENT_KEY isn't set, so ${byCount(noKey, "1 message", `${noKey} messages`)} for ${name} ${byCount(noKey, "wasn't", "weren't")} marked delivered. The dashboard shows ${byCount(noKey, "it", "them")} as notified.\n`);
  }
  const rejected = count("key_rejected");
  if (rejected > 0) {
    blocks.push(
      `Inbots rejected ${name}'s agent key, so ${byCount(rejected, "1 message", `${rejected} messages`)} ${byCount(rejected, "wasn't", "weren't")} marked delivered.\n\n` +
        `To make a new key, run:\n  ${setUpCommand(agentId, true)}\n`,
    );
  }
  const notFound = count("not_found");
  if (notFound > 0) {
    blocks.push(`Inbots has no delivery for ${byCount(notFound, "1 message", `${notFound} messages`)} shown to ${name}, so ${byCount(notFound, "it wasn't", "they weren't")} marked delivered.\n`);
  }
  const failed = notMarked.filter((entry) => entry.reason === "failed");
  if (failed.length > 0) {
    // ponytail: the first reason stands for all; they share one run and one server, so they rarely differ.
    const reason = failed[0]?.detail ?? "no reason given";
    blocks.push(`Couldn't mark ${byCount(failed.length, "1 message", `${failed.length} messages`)} for ${name} delivered (${reason}). The dashboard shows ${byCount(failed.length, "it", "them")} as notified.\n`);
  }
  if (blocks.length > 0) io.writeErr(blocks.join("\n"));
}

// undefined: not given. NaN: given but not a whole number ≥ 1 (so "1.5", "-1", "0x10" and "" are refused).
function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return /^\d+$/.test(value) && Number(value) >= 1 && Number.isSafeInteger(Number(value)) ? Number(value) : Number.NaN;
}

function byCount(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}
