// The server boundary: every call core can make to Inbots, and what each returns.
// Not a plugin point; it keeps HTTP codes, snake_case and zod in http-inbots-api.ts.
// Wire contract: task-testing/tester-b/cli-auth/contract.md rev 4; the agent and delivery calls follow the
// listen design page until their contract lands.
import type { Agent } from "./agent.ts";

export interface InbotsApi {
  startDeviceLogin(machineName: string, signal: AbortSignal): Promise<ApiResult<DeviceLogin>>;
  pollDeviceLogin(deviceCode: string, signal: AbortSignal): Promise<ApiResult<DeviceLoginPoll>>;
  revokeCliToken(token: string, signal: AbortSignal): Promise<ApiResult<CliTokenRevocation>>;
  listWorkspaces(token: string, signal: AbortSignal): Promise<ApiResult<Workspace[]>>;
  // Never retried by anyone: once the request may have reached the server, a retry can only get a 409.
  createAgent(token: string, request: CreateAgentRequest, signal: AbortSignal): Promise<ApiResult<AgentCreation>>;
  // The server scopes agents by workspace, so each agent call names it; its name fills Agent.workspace.
  listAgents(token: string, workspace: AgentWorkspace, signal: AbortSignal): Promise<ApiResult<Agent[]>>;
  getAgent(token: string, workspace: AgentWorkspace, agentId: string, signal: AbortSignal): Promise<ApiResult<AgentLookup>>;
  getWebhookSecret(token: string, workspace: AgentWorkspace, agentId: string, signal: AbortSignal): Promise<ApiResult<WebhookSecretLookup>>;
  // url null turns the webhook off. Must never change the signing secret.
  setAgentWebhook(token: string, workspace: AgentWorkspace, agentId: string, url: string | null, signal: AbortSignal): Promise<ApiResult<WebhookUpdate>>;
  // Never retried, like createAgent: once sent, the old key may already be dead.
  issueAgentKey(token: string, workspace: AgentWorkspace, agentId: string, signal: AbortSignal): Promise<ApiResult<AgentKeyIssue>>;
  // Carries the agent's own key, not the CLI token.
  markDelivered(agentKey: string, deliveryId: string, signal: AbortSignal): Promise<ApiResult<DeliveryMark>>;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

// unavailable: a network error, the 10 s timeout or a 5xx, so retryable. For createAgent only: the request
//   never left the machine (connection refused, or the host didn't resolve).
// rejected: a 4xx the adapter doesn't map to a domain status.
// malformed: a body that doesn't match the contract.
// sign_in_invalid: a 401 on a call carrying the CLI token; the user signs in again.
// outcome_unknown: createAgent and issueAgentKey only. The request may have reached the server (a 5xx, a timeout, an
//   unreadable 2xx, or Ctrl-C after sending, with reason "cancelled"), so the agent or new key may exist.
export type ApiFailure = {
  type: "unavailable" | "rejected" | "malformed" | "sign_in_invalid" | "outcome_unknown";
  reason: string;
};

export type DeviceLogin = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresInSeconds: number;
};

export type DeviceLoginPoll =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "cannot_continue"; reason: string } // 404 unknown code, 409 already completed
  | { status: "approved"; signIn: CliSignIn };

export type CliSignIn = { token: string; user: { id: string; username: string; email: string } };

export type CliTokenRevocation = { status: "revoked" } | { status: "already_invalid" }; // 401

export type Workspace = { id: string; name: string; role: "owner" | "member" };

export type CreateAgentRequest = { workspaceId: string; username: string; description?: string };

export type CreatedAgent = { id: string; username: string; description: string | null; apiKey: string };

export type AgentCreation =
  | { status: "created"; agent: CreatedAgent }
  | { status: "invalid"; message: string } // 400: the server's message, as is
  | { status: "workspace_not_found"; message: string } // 404
  | { status: "name_taken"; message: string }; // 409

export type AgentWorkspace = Agent["workspace"];

export type AgentLookup = { status: "found"; agent: Agent } | { status: "not_found" }; // 404

// not_set: the agent has no signing secret on the server, so no event of its can be checked.
export type WebhookSecretLookup = { status: "found"; secret: string } | { status: "not_set" } | { status: "not_found" };

export type WebhookUpdate = { status: "updated" } | { status: "not_found" };

export type AgentKeyIssue = { status: "issued"; apiKey: string } | { status: "not_found" };

// key_rejected: a 401 on the agent key. Not sign_in_invalid, which sends the user to auth login.
// ponytail: no already_marked; the server answers 200 for a repeat, so marked covers it.
export type DeliveryMark = { status: "marked" } | { status: "not_found" } | { status: "key_rejected" };
