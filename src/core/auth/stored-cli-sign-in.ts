// How the CLI's sign-in is stored in the SecretStore. Its own file because it changes only when the
// stored format does, and it has its own tests; login and logout both use it.
import type { CliSignIn } from "../../ports/inbots-api.ts";

export const CLI_SIGN_IN_SECRET_NAME = "cli-sign-in";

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
