// The failures every signed-in command shares (no sign-in, an unreadable or expired one, and what the
// server call can end in), written one way: as text, or with --json as one line of
// {"ok":false,"reason","message"} on stderr. Each command maps its own outcomes first.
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
  unavailableNote?: string; // added after the unavailable headline, e.g. "No agent was created."
};

const LOGIN = "inbots auth login";

/** Writes the failure to stderr and returns its exit code, 1. */
export function writeFailure(io: Io, failure: SharedFailure, options: FailureOutputOptions): 1 {
  const { reason, headline, recovery } = describe(failure, options);
  if (options.json) {
    io.writeErr(`${JSON.stringify({ ok: false, reason, message: headline })}\n`);
  } else {
    io.writeErr(recovery === undefined ? `${headline}\n` : `${headline}\n\n${recovery.label}\n  ${recovery.command}\n`);
  }
  return 1;
}

// No install command until the package is published: `inbots` is unclaimed on npm (Plan v26).
export function malformedHeadline(reason: string): string {
  return `Inbots sent an answer this CLI doesn't understand (${reason}). The CLI may be out of date. Update it, then try again.`;
}

function describe(
  failure: SharedFailure,
  options: FailureOutputOptions,
): { reason: string; headline: string; recovery?: { label: string; command: string } } {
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
      return { reason: type, headline: [`Can't reach Inbots (${reason}).`, ...(options.unavailableNote ? [options.unavailableNote] : [])].join(" "), recovery: retry };
    case "rejected":
      return { reason: type, headline: `Inbots turned down the request (${reason}).`, recovery: retry };
    case "malformed":
      return { reason: type, headline: malformedHeadline(reason) };
  }
}
