// How a command writes a failure: as text (headline, blank line, the command to run next), or with --json as
// one line of {"ok":false,"reason","message"} on stderr. It holds the failures every signed-in command shares
// (no sign-in, an unreadable or expired one, and what the server call can end in), each command's own
// failures through writeCommandFailure, and the fix lines several commands print for a damaged agent.
import type { ApiFailure } from "../../../ports/inbots-api.ts";
import type { Io } from "./command-dispatch.ts";

export type SharedFailure =
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  // outcome_unknown is left out: only agent create can hit it, and it says more than a retry line.
  | { status: "failed"; failure: ApiFailure & { type: Exclude<ApiFailure["type"], "outcome_unknown"> } };

export type FailureOutputOptions = {
  json: boolean;
  retryCommand: string; // e.g. "inbots workspace list"
  changeNote?: string; // what did or didn't change, added after the unavailable or rejected headline, e.g. "No agent was created."
};

// A command's own failure, in the same layout as the shared ones. reason is the --json reason.
export type CommandFailure = { reason: string; headline: string; recovery?: { label: string; command: string } };

const LOGIN = "inbots auth login";

/** Writes the failure to stderr and returns its exit code, 1. */
export function writeFailure(io: Io, failure: SharedFailure, options: FailureOutputOptions): 1 {
  return writeCommandFailure(io, options.json, describe(failure, options));
}

/** Writes a command's own failure to stderr and returns its exit code, 1. */
export function writeCommandFailure(io: Io, json: boolean, { reason, headline, recovery }: CommandFailure): 1 {
  if (json) {
    io.writeErr(`${JSON.stringify({ ok: false, reason, message: headline })}\n`);
  } else {
    io.writeErr(recovery === undefined ? `${headline}\n` : `${headline}\n\n${recovery.label}\n  ${recovery.command}\n`);
  }
  return 1;
}

/**
 * A use case's sign-in or server failure as a SharedFailure. outcome_unknown becomes unavailable: only agent
 * create and a new key can lose an answer that changed something, and both say so themselves.
 */
export function toSharedFailure(
  outcome: { status: "not_signed_in" } | { status: "sign_in_unreadable"; reason: string } | { status: "failed"; failure: ApiFailure },
): SharedFailure {
  if (outcome.status !== "failed") return outcome;
  const { type, reason } = outcome.failure;
  return { status: "failed", failure: { type: type === "outcome_unknown" ? "unavailable" : type, reason } };
}

/** The command as typed, for a retry line. Single quotes, so a copied `$` or backtick stays literal. */
export function typedCommand(command: string, args: string[]): string {
  return [command, ...args.map((arg) => (/^[\w.:/@=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))].join(" ");
}

/** The command that sets an agent up on this machine; the only place the CLI spells it. */
export function setUpCommand(agentId: string, newKey = false): string {
  return `inbots agent setup --agent ${agentId}${newKey ? " --new-key" : ""}`;
}

/** The block shown for agents whose settings on this machine are damaged; "" when there are none. */
export function damagedAgentsText(agentIds: string[]): string {
  if (agentIds.length === 0) return "";
  const headline =
    agentIds.length === 1
      ? "1 agent can't receive messages: its settings on this machine are damaged.\n\nTo fix it, set it up again:\n"
      : `${agentIds.length} agents can't receive messages: their settings on this machine are damaged.\n\nTo fix them, set each up again:\n`;
  return headline + agentIds.map((agentId) => `  ${setUpCommand(agentId)}\n`).join("");
}

// No install command until the package is published: `inbots` is unclaimed on npm (Plan v26).
export function malformedHeadline(reason: string): string {
  return `Inbots sent an answer this CLI doesn't understand (${reason}). The CLI may be out of date. Update it, then try again.`;
}

function describe(
  failure: SharedFailure,
  options: FailureOutputOptions,
): CommandFailure {
  if (failure.status === "not_signed_in") {
    return { reason: "not_signed_in", headline: "You're not signed in to Inbots.", recovery: { label: "To sign in, run:", command: LOGIN } };
  }
  if (failure.status === "sign_in_unreadable") {
    return {
      reason: "sign_in_unreadable",
      headline: `Can't read your Inbots sign-in (${failure.reason}).`,
      recovery: { label: "To sign in again, run:", command: LOGIN },
    };
  }
  const { type, reason } = failure.failure;
  const retry = { label: "To try again, run:", command: options.retryCommand };
  switch (type) {
    case "sign_in_invalid":
      return { reason: type, headline: "Your Inbots sign-in has expired or was revoked.", recovery: { label: "To sign in again, run:", command: LOGIN } };
    case "unavailable":
      return { reason: type, headline: withChangeNote(`Can't reach Inbots (${reason}).`, options.changeNote), recovery: retry };
    case "rejected":
      return { reason: type, headline: withChangeNote(`Inbots turned down the request (${reason}).`, options.changeNote), recovery: retry };
    case "malformed":
      return { reason: type, headline: malformedHeadline(reason) };
  }
}

function withChangeNote(headline: string, changeNote: string | undefined): string {
  return changeNote ? `${headline} ${changeNote}` : headline;
}
