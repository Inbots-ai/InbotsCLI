// Logout: revoke the stored CLI token, then remove it. If the revoke fails nothing is removed, so the user
// can run logout again. Agent keys, webhook secrets and agent profiles are never touched.
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ApiFailure } from "../../ports/inbots-api.ts";
import type { SecretLocation, SecretStore } from "../../ports/secret-store.ts";
import type { CorePorts } from "../core-ports.ts";
import { CLI_SIGN_IN_SECRET_NAME, decodeCliSignIn } from "../stored-cli-sign-in.ts";

export type LogoutOutcome =
  | { status: "not_signed_in" }
  | { status: "signed_out"; tokenWasAlreadyInvalid: boolean; removedFrom: SecretLocation }
  | { status: "removed_unreadable"; removedFrom: SecretLocation }
  | { status: "failed"; failure: LogoutFailure };

export type LogoutFailure =
  | { step: "read_stored_sign_in"; reason: string }
  | { step: "revoke_cli_token"; apiFailure: ApiFailure } // nothing removed
  | { step: "remove_sign_in"; reason: string; tokenRevoked: boolean }; // local copy left; false: an unreadable copy, nothing sent

export async function logout(ports: CorePorts, signal: AbortSignal): Promise<LogoutOutcome> {
  const { api, secrets, debug } = ports;

  let stored;
  try {
    stored = await secrets.read(CLI_SIGN_IN_SECRET_NAME, signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return failed({ step: "read_stored_sign_in", reason: reasonOf(error) });
  }
  if (stored === undefined) return { status: "not_signed_in" };
  const removedFrom = stored.location;

  const signIn = decodeCliSignIn(stored.secret);
  if (signIn === undefined) {
    // No token to send, so the server isn't called.
    const reason = await removeSignIn(secrets, debug, signal);
    return reason === undefined
      ? { status: "removed_unreadable", removedFrom }
      : failed({ step: "remove_sign_in", reason, tokenRevoked: false });
  }

  const revoked = await api.revokeCliToken(signIn.token, signal);
  debug("logout.revoke", { result: revoked.ok ? revoked.data.status : revoked.failure.type });
  if (!revoked.ok) return failed({ step: "revoke_cli_token", apiFailure: revoked.failure });

  const reason = await removeSignIn(secrets, debug, signal);
  if (reason !== undefined) return failed({ step: "remove_sign_in", reason, tokenRevoked: true });
  return { status: "signed_out", tokenWasAlreadyInvalid: revoked.data.status === "already_invalid", removedFrom };
}

/** The failure's reason, or undefined once removed. Ctrl-C here is a failure too: the token may already be revoked. */
async function removeSignIn(secrets: SecretStore, debug: DebugLog, signal: AbortSignal): Promise<string | undefined> {
  try {
    await secrets.remove(CLI_SIGN_IN_SECRET_NAME, signal);
    debug("logout.remove", { result: "ok" });
    return undefined;
  } catch (error) {
    debug("logout.remove", { result: "failed" });
    return reasonOf(error);
  }
}

function failed(failure: LogoutFailure): LogoutOutcome {
  return { status: "failed", failure };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
