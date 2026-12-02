// The server boundary: every call core can make to Inbots, and what each returns.
// Not a plugin point; it keeps HTTP codes, snake_case and zod in http-inbots-api.ts.
// Wire contract: task-testing/tester-b/cli-auth/contract.md rev 4; the agent and delivery calls follow the
// server's listen endpoints page (Q55MHToUx246EtEZbZfY8s) until contract rev 5 lands.
import type { Agent } from "./agent.ts";

export interface InbotsApi {
  startDeviceLogin(machineName: string, signal: AbortSignal): Promise<ApiResult<DeviceLogin>>;
  pollDeviceLogin(deviceCode: string, signal: AbortSignal): Promise<ApiResult<DeviceLoginPoll>>;
  revokeCliToken(token: string, signal: AbortSignal): Promise<ApiResult<CliTokenRevocation>>;
  listWorkspaces(token: string, signal: AbortSignal): Promise<ApiResult<Workspace[]>>;
  // Never retried by anyone: once the request may have reached the server, a retry can only get a 409.
  createAgent(token: string, request: CreateAgentRequest, signal: AbortSignal): Promise<ApiResult<AgentCreation>>;
  // The server scopes agents by workspace, so each agent call names it; its name fills Agent.workspace.
  // Archived agents included, marked, so setup can say "restore it first" rather than "not found".
  listAgents(token: string, workspace: AgentWorkspace, signal: AbortSignal): Promise<ApiResult<ListedAgent[]>>;
  // Points the webhook at url and returns the agent's signing secret, which the server never changes.
  setWebhook(token: string, workspace: AgentWorkspace, agentId: string, url: string, signal: AbortSignal): Promise<ApiResult<WebhookSet>>;
  // Clears the webhook only while it still points at ifUrl; the server does the compare-and-set.
  clearWebhook(token: string, workspace: AgentWorkspace, agentId: string, ifUrl: string, signal: AbortSignal): Promise<ApiResult<WebhookClear>>;
  // Never retried, like createAgent: once sent, the old key may already be dead.
  rotateAgentKey(token: string, workspace: AgentWorkspace, agentId: string, signal: AbortSignal): Promise<ApiResult<AgentKeyRotation>>;
  // Carries the agent's own key, not the CLI token.
  markDelivered(agentKey: string, deliveryId: string, signal: AbortSignal): Promise<ApiResult<DeliveryMark>>;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

// unavailable: a network error, the 10 s timeout or a 5xx, so retryable. For createAgent only: the request
//   never left the machine (connection refused, or the host didn't resolve).
// rejected: a 4xx the adapter doesn't map to a domain status.
// malformed: a body that doesn't match the contract.
// sign_in_invalid: a 401 on a call carrying the CLI token; the user signs in again.
// outcome_unknown: createAgent and rotateAgentKey only. The request may have reached the server (a 5xx, a timeout, an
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

// archived: the server's archivedAt is set. The adapter always sets it; optional only so fakes can pass a
// plain Agent. Never saved in agent.json.
export type ListedAgent = Agent & { archived?: boolean };

// refused: a 400, for a bad URL or an archived agent; message is the server's, as is.
export type WebhookSet = { status: "set"; secret: string } | { status: "not_found" } | { status: "refused"; message: string };

// pointed_elsewhere: the webhook was empty or pointed at another URL, so it was left alone.
export type WebhookClear = { status: "cleared" } | { status: "pointed_elsewhere" } | { status: "not_found" };

export type AgentKeyRotation = { status: "issued"; apiKey: string } | { status: "not_found" } | { status: "refused"; message: string };

// key_rejected: a 401 on the agent key. Not sign_in_invalid, which sends the user to auth login.
// ponytail: no already_marked; the server answers 200 for a repeat, so marked covers it.
export type DeliveryMark = { status: "marked" } | { status: "not_found" } | { status: "key_rejected" };
