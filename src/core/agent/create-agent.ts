// Create one agent in a workspace with the stored CLI sign-in, and hand back its key once. Nothing is
// stored: the ports' secret store is read-only, and the key leaves only in the created outcome.
import type { AgentWorkspace, ApiFailure, CreateAgentRequest, CreatedAgent } from "../../ports/inbots-api.ts";
import type { ReadOnlyCorePorts } from "../core-ports.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";
import { findWorkspace } from "./find-agent.ts";

export type CreateAgentOutcome =
  // workspace: with its name, so the command says where the agent was created without showing an id.
  | { status: "created"; agent: CreatedAgent; workspace: AgentWorkspace }
  | { status: "workspace_not_found" } // not one of the user's workspaces, found before or by the create
  | { status: "invalid" | "name_taken"; message: string } // the server's message, as is
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  | { status: "failed"; failure: ApiFailure };

/** Sends the create exactly once: a lost answer may still have created the agent, so it's never retried. */
export async function createAgent(ports: ReadOnlyCorePorts, request: CreateAgentRequest, signal: AbortSignal): Promise<CreateAgentOutcome> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { status: "not_signed_in" };
  if (stored.status === "unreadable") return { status: "sign_in_unreadable", reason: stored.reason };

  const { token } = stored.signIn;

  // Looked up first, so a workspace the user isn't in never reaches the create, and the name is known.
  const found = await findWorkspace(ports.api, token, request.workspaceId, signal);
  if (found.status !== "found") return found;

  const created = await ports.api.createAgent(token, request, signal);
  if (!created.ok) return { status: "failed", failure: created.failure };
  const creation = created.data;
  if (creation.status === "workspace_not_found") return { status: "workspace_not_found" };
  if (creation.status !== "created") return { status: creation.status, message: creation.message };

  ports.debug("agent.created", { workspace_id: request.workspaceId, agent_id: creation.agent.id });
  return { status: "created", agent: creation.agent, workspace: found.workspace };
}
