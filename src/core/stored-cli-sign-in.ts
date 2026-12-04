// How the CLI's sign-in is stored in the SecretStore. Its own file because it changes only when the
// stored format does, and it has its own tests. Shared core: auth, workspace and agent all read it.
import type { CliSignIn } from "../ports/inbots-api.ts";
import type { SecretStore } from "../ports/secret-store.ts";

export const CLI_SIGN_IN_SECRET_NAME = "cli-sign-in";

export type StoredCliSignIn =
  | { status: "signed_in"; signIn: CliSignIn }
  | { status: "not_signed_in" }
  | { status: "unreadable"; reason: string };

/** The stored sign-in for a use case that only needs its token. Throws only AbortError. */
export async function readCliSignIn(secrets: Pick<SecretStore, "read">, signal: AbortSignal): Promise<StoredCliSignIn> {
  let stored;
  try {
    stored = await secrets.read(CLI_SIGN_IN_SECRET_NAME, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { status: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
  if (stored === undefined) return { status: "not_signed_in" };
  const signIn = decodeCliSignIn(stored.secret);
  return signIn === undefined
    ? { status: "unreadable", reason: "the stored value isn't a sign-in this CLI wrote" }
    : { status: "signed_in", signIn };
}

export function encodeCliSignIn(signIn: CliSignIn): string {
  return JSON.stringify({ token: signIn.token, user: { id: signIn.user.id, username: signIn.user.username, email: signIn.user.email } });
}

/** undefined for anything that isn't a sign-in this CLI wrote. Checked by hand: core can't import zod. */
export function decodeCliSignIn(secret: string): CliSignIn | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.user)) return undefined;
  const { token } = parsed;
  const { id, username, email } = parsed.user;
  if (typeof token !== "string" || token === "" || typeof id !== "string" || typeof username !== "string" || typeof email !== "string") {
    return undefined;
  }
  return { token, user: { id, username, email } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
