// The agents of one workspace, each marked with whether it is set up on this machine. Stores nothing.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox, UnreadableAgent } from "../../ports/agent-inbox.ts";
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

// unreadable: set up here once, but its agent.json can't be read now; the outcome's unreadable says why.
export type AgentRow = { agent: Agent; here: "set_up" | "not_set_up" | "unreadable" };

export type ListAgentsOutcome =
  // unreadable: every broken agent.json on this machine, whatever its workspace, since its workspace is unknown.
  | { status: "listed"; workspace: AgentWorkspace; agents: AgentRow[]; unreadable: UnreadableAgent[] }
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

  const local = await ports.inbox.loadAgents(signal);
  const setUp = new Set(local.agents.map((agent) => agent.id));
  const broken = new Set(local.unreadable.map((agent) => agent.id));
  const here = (id: string): AgentRow["here"] => (setUp.has(id) ? "set_up" : broken.has(id) ? "unreadable" : "not_set_up");
  ports.debug("agent.listed", { workspace_id: workspaceId, agents: listed.data.length, unreadable: local.unreadable.length });
  return {
    status: "listed",
    workspace: found.workspace,
    // ponytail: archived agents hidden; a --archived flag can show them when someone needs it.
    agents: listed.data.flatMap(({ archived, ...agent }) => (archived ? [] : [{ agent, here: here(agent.id) }])),
    unreadable: local.unreadable,
  };
}
