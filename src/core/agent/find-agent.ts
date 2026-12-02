// The workspace and agent a user named, looked up on the server. Shared by list-agents and set-up-agent.
import type { Agent } from "../../ports/agent.ts";
import type { AgentWorkspace, ApiFailure, InbotsApi } from "../../ports/inbots-api.ts";

export type WorkspaceFind =
  | { status: "found"; workspace: AgentWorkspace }
  | { status: "workspace_not_found" }
  | { status: "failed"; failure: ApiFailure };

export type AgentFind =
  | { status: "found"; agent: Agent }
  | { status: "archived"; agent: Agent } // restore it on the dashboard first
  | { status: "not_found" }
  | { status: "failed"; failure: ApiFailure };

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

/** By id, then by name. A live agent's name wins over an archived one's, since the server frees an archived
 *  agent's name for reuse. */
export async function findAgent(
  api: Pick<InbotsApi, "listAgents">,
  token: string,
  workspace: AgentWorkspace,
  nameOrId: string,
  signal: AbortSignal,
): Promise<AgentFind> {
  const listed = await api.listAgents(token, workspace, signal);
  if (!listed.ok) return { status: "failed", failure: listed.failure };
  const named = listed.data.filter((candidate) => candidate.username === nameOrId);
  const match =
    listed.data.find((candidate) => candidate.id === nameOrId) ?? named.find((candidate) => !candidate.archived) ?? named[0];
  if (match === undefined) return { status: "not_found" };
  const { archived, ...agent } = match; // archived is the server's, never stored
  return { status: archived ? "archived" : "found", agent };
}
