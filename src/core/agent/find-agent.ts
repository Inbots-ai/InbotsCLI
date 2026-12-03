// The workspace and agent a user picked by id, looked up on the server. findWorkspace is shared by
// list-agents and create-agent; findAgent is set-up-agent's.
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

/** The workspace's name comes from here: agents are shown and stored with it, never with a bare id. */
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

/**
 * By id only, in every workspace the user is in: there's no server lookup by agent id, so this is
 * listWorkspaces, then listAgents per workspace until one has it. A workspace whose list fails makes the whole
 * find failed, never not_found: the agent may be in that workspace.
 */
export async function findAgent(
  api: Pick<InbotsApi, "listWorkspaces" | "listAgents">,
  token: string,
  agentId: string,
  signal: AbortSignal,
): Promise<AgentFind> {
  const workspaces = await api.listWorkspaces(token, signal);
  if (!workspaces.ok) return { status: "failed", failure: workspaces.failure };
  for (const { id, name } of workspaces.data) {
    const listed = await api.listAgents(token, { id, name }, signal);
    if (!listed.ok) return { status: "failed", failure: listed.failure };
    const match = listed.data.find((candidate) => candidate.id === agentId);
    if (match === undefined) continue;
    const { archived, ...agent } = match; // archived is the server's, never stored
    return { status: archived ? "archived" : "found", agent };
  }
  return { status: "not_found" };
}
