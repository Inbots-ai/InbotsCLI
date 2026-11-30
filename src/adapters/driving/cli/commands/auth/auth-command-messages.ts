// Every line `inbots auth login` and `inbots auth logout` print, so wording changes
// touch only this file. Failures follow the anatomy: headline with its cause, a
// blank line, a recovery line ending in ":", then the command indented below it.
import type { ApiFailure } from "../../../../../ports/inbots-api.ts";
import type { SecretLocation } from "../../../../../ports/secret-store.ts";
import type { LoginOutcome } from "../../../../../core/auth/login.ts";
import type { LogoutOutcome } from "../../../../../core/auth/logout.ts";

export const STILL_TRYING_TEXT = "Can't reach Inbots, still trying…\n";

const LOGIN = "inbots auth login";
const LOGOUT = "inbots auth logout";

export function codeReadyText(code: { userCode: string; verificationUri: string }, openedBrowser: boolean): string {
  return [
    `To sign in, open ${code.verificationUri} and enter this code:`,
    "",
    `    ${code.userCode}`,
    "",
    "If you're an agent, ask your user to do this.",
    ...(openedBrowser ? ["Opened it in your browser."] : []),
    "Waiting for approval… (Ctrl-C to cancel)",
  ].map(line).join("");
}

export function loginOutcomeText(outcome: LoginOutcome): string {
  if (outcome.status === "signed_in") {
    const lines = [`Signed in as ${outcome.email}.`, ...savedInFileLines(outcome.storedIn)];
    if (outcome.replaced?.tokenRevoked === true) lines.push(`Replaced the earlier sign-in as ${outcome.replaced.email}.`);
    if (outcome.replaced?.tokenRevoked === false) {
      lines.push(
        `Replaced the earlier sign-in as ${outcome.replaced.email}, but couldn't revoke its token. Unused, it stops working 90 days after its last use.`,
      );
    }
    return lines.map(line).join("");
  }

  const failure = outcome.failure;
  switch (failure.step) {
    case "read_stored_sign_in":
      return failureText(`Can't read your saved sign-in (${failure.reason}). Nothing was sent to Inbots.`, "Fix that, then run:", LOGIN);
    case "start_device_login":
      if (failure.apiFailure.type === "unavailable") {
        return failureText(`Can't reach Inbots to start the sign-in (${failure.apiFailure.reason}).`, "Check your connection, then run:", LOGIN);
      }
      return rejectedOrMalformedText(failure.apiFailure);
    case "poll_device_login":
      if ("ended" in failure) {
        if (failure.ended === "expired") return failureText("The code expired before it was approved.", "To get a new code, run:", LOGIN);
        return failureText(`This sign-in can't continue (${failure.reason}).`, "To start a new one, run:", LOGIN);
      }
      if (failure.apiFailure.type === "unavailable") {
        return failureText(
          `Lost contact with Inbots, and the code expired while waiting (${failure.apiFailure.reason}).`,
          "Check your connection, then run:",
          LOGIN,
        );
      }
      return rejectedOrMalformedText(failure.apiFailure);
    case "save_sign_in":
      return failureText(
        failure.tokenRevoked
          ? `Approved, but the sign-in couldn't be saved (${failure.reason}). The new token was revoked, so nothing is left behind.`
          : `Approved, but the sign-in couldn't be saved (${failure.reason}), and the new token couldn't be revoked. Unused, it stops working after 90 days.`,
        "Fix that, then run:",
        LOGIN,
      );
  }
}

export function logoutOutcomeText(outcome: LogoutOutcome): string {
  switch (outcome.status) {
    case "not_signed_in":
      return line("Not signed in on this machine.");
    case "signed_out":
      return [
        "Signed out on this machine. Your agents keep working: they use their own keys, not this sign-in.",
        ...(outcome.tokenWasAlreadyInvalid ? ["The token had already expired or been revoked."] : []),
        ...(outcome.removedFrom.type === "file" ? [`Removed it from ${outcome.removedFrom.path}.`] : []),
      ].map(line).join("");
    case "removed_unreadable":
      return line("Removed a sign-in this CLI couldn't read. If it was still valid, it stops working 90 days after its last use.");
    case "failed":
      break;
  }

  const failure = outcome.failure;
  switch (failure.step) {
    case "read_stored_sign_in":
      return failureText(`Can't read your saved sign-in (${failure.reason}). Nothing was changed.`, "Fix that, then run:", LOGOUT);
    case "revoke_cli_token":
      if (failure.apiFailure.type === "unavailable") {
        return failureText(
          `Can't reach Inbots to revoke your sign-in (${failure.apiFailure.reason}). Nothing was removed.`,
          "When you're back online, run:",
          LOGOUT,
        );
      }
      if (failure.apiFailure.type === "rejected") {
        return failureText(`Inbots turned down the revoke (${failure.apiFailure.reason}). Nothing was removed.`, "To try again, run:", LOGOUT);
      }
      return malformedText(failure.apiFailure);
    case "remove_sign_in":
      return failureText(
        failure.tokenRevoked
          ? `Revoked your sign-in, but couldn't remove it from this machine (${failure.reason}). It no longer works.`
          : `Couldn't remove a sign-in this CLI couldn't read (${failure.reason}).`,
        "Fix that, then run:",
        LOGOUT,
      );
  }
}

function savedInFileLines(location: SecretLocation): string[] {
  if (location.type !== "file") return [];
  return ["No system keychain on this machine, so your sign-in is saved in", `${location.path}, readable only by your user.`];
}

function rejectedOrMalformedText(apiFailure: ApiFailure): string {
  if (apiFailure.type === "rejected") return failureText(`Inbots turned down the sign-in (${apiFailure.reason}).`, "To start again, run:", LOGIN);
  return malformedText(apiFailure);
}

function malformedText(apiFailure: ApiFailure): string {
  // No install command until the package is published: `inbots` is unclaimed on npm (Plan v26).
  return line(`Inbots sent an answer this CLI doesn't understand (${apiFailure.reason}). The CLI may be out of date. Update it, then try again.`);
}

function failureText(headline: string, recovery: string, command: string): string {
  return [headline, "", recovery, `  ${command}`].map(line).join("");
}

function line(text: string): string {
  return `${text}\n`;
}
