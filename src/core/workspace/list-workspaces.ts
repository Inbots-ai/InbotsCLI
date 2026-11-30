// The signed-in user's workspaces, in the server's order. Reads the sign-in and stores nothing: its
// ports are read-only, so caching the list or the token elsewhere won't compile.
import type { ApiFailure, Workspace } from "../../ports/inbots-api.ts";
import type { ReadOnlyCorePorts } from "../core-ports.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";

export type ListWorkspacesOutcome =
  | { status: "listed"; workspaces: Workspace[] }
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  | { status: "failed"; failure: ApiFailure };

export async function listWorkspaces(ports: ReadOnlyCorePorts, signal: AbortSignal): Promise<ListWorkspacesOutcome> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { status: "not_signed_in" };
  if (stored.status === "unreadable") return { status: "sign_in_unreadable", reason: stored.reason };

  const listed = await ports.api.listWorkspaces(stored.signIn.token, signal);
  if (!listed.ok) return { status: "failed", failure: listed.failure };
  ports.debug("workspace.listed", { count: listed.data.length });
  return { status: "listed", workspaces: listed.data };
}
