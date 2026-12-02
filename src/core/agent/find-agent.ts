// The workspace and agent a user named, looked up on the server. Shared by list-agents and set-up-agent.
import type { Agent } from "../../ports/agent.ts";
import type { AgentWorkspace, ApiFailure, InbotsApi } from "../../ports/inbots-api.ts";

export type WorkspaceFind =
  | { status: "found"; workspace: AgentWorkspace }
  | { status: "workspace_not_found" }
  | { status: "failed"; failure: ApiFailure };

export type AgentFind = { status: "found"; agent: Agent } | { status: "not_found" } | { status: "failed"; failure: ApiFailure };

/** The workspace's name comes from here: agents are shown and stored by name, never by bare id. */
export async function findWorkspace(
  api: Pick<InbotsApi, "listWorkspaces">,
  token: string,
  workspaceId: string,
  signal: AbortSignal,
): Promise<WorkspaceFind> {
  const listed = await api.listWorkspaces(token, signal);
  if (!listed.ok) return { status: "failed", failure: listed.failure };
  const workspace = listed.data.find((candidate) => candidate.id === workspaceId);
  return workspace === undefined ? { status: "workspace_not_found" } : { status: "found", workspace: { id: workspace.id, name: workspace.name } };
}

/** By id or by name. Names are unique inside a workspace, so there is never more than one match. */
export async function findAgent(
  api: Pick<InbotsApi, "listAgents">,
  token: string,
  workspace: AgentWorkspace,
  nameOrId: string,
  signal: AbortSignal,
): Promise<AgentFind> {
  const listed = await api.listAgents(token, workspace, signal);
  if (!listed.ok) return { status: "failed", failure: listed.failure };
  const agent = listed.data.find((candidate) => candidate.id === nameOrId) ?? listed.data.find((candidate) => candidate.username === nameOrId);
  return agent === undefined ? { status: "not_found" } : { status: "found", agent };
}
