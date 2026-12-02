// The agents of one workspace, each marked with whether it is set up on this machine. Stores nothing.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { AgentWorkspace, ApiFailure, InbotsApi } from "../../ports/inbots-api.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";
import { findWorkspace } from "./find-agent.ts";

export type ListAgentsPorts = {
  api: Pick<InbotsApi, "listWorkspaces" | "listAgents">;
  secrets: Pick<SecretStore, "read">;
  inbox: Pick<AgentInbox, "loadAgents">;
  debug: DebugLog;
};

export type AgentRow = { agent: Agent; setUpHere: boolean };

export type ListAgentsOutcome =
  | { status: "listed"; workspace: AgentWorkspace; agents: AgentRow[] }
  | { status: "workspace_not_found" }
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  | { status: "failed"; failure: ApiFailure };

export async function listAgents(ports: ListAgentsPorts, workspaceId: string, signal: AbortSignal): Promise<ListAgentsOutcome> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { status: "not_signed_in" };
  if (stored.status === "unreadable") return { status: "sign_in_unreadable", reason: stored.reason };
  const { token } = stored.signIn;

  const found = await findWorkspace(ports.api, token, workspaceId, signal);
  if (found.status !== "found") return found;
  const listed = await ports.api.listAgents(token, found.workspace, signal);
  if (!listed.ok) return { status: "failed", failure: listed.failure };

  const setUpHere = new Set((await ports.inbox.loadAgents(signal)).map((agent) => agent.id));
  ports.debug("agent.listed", { workspace_id: workspaceId, agents: listed.data.length });
  return {
    status: "listed",
    workspace: found.workspace,
    // ponytail: archived agents hidden; a --archived flag can show them when someone needs it.
    agents: listed.data.flatMap(({ archived, ...agent }) => (archived ? [] : [{ agent, setUpHere: setUpHere.has(agent.id) }])),
  };
}
