// Create one agent in a workspace with the stored CLI sign-in, and hand back its key once. Nothing is
// stored: the ports' secret store is read-only, and the key leaves only in the created outcome.
import type { AgentCreation, ApiFailure, CreateAgentRequest, CreatedAgent } from "../../ports/inbots-api.ts";
import type { ReadOnlyCorePorts } from "../core-ports.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";

export type CreateAgentOutcome =
  | { status: "created"; agent: CreatedAgent; workspaceId: string }
  | { status: Exclude<AgentCreation["status"], "created">; message: string } // the server's message, as is
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  | { status: "failed"; failure: ApiFailure };

/** Sends the create exactly once: a lost answer may still have created the agent, so it's never retried. */
export async function createAgent(ports: ReadOnlyCorePorts, request: CreateAgentRequest, signal: AbortSignal): Promise<CreateAgentOutcome> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { status: "not_signed_in" };
  if (stored.status === "unreadable") return { status: "sign_in_unreadable", reason: stored.reason };

  const created = await ports.api.createAgent(stored.signIn.token, request, signal);
  if (!created.ok) return { status: "failed", failure: created.failure };
  const creation = created.data;
  if (creation.status !== "created") return { status: creation.status, message: creation.message };

  ports.debug("agent.created", { workspace_id: request.workspaceId, agent_id: creation.agent.id });
  return { status: "created", agent: creation.agent, workspaceId: request.workspaceId };
}
