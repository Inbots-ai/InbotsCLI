// The server boundary: every call core can make to Inbots, and what each returns.
// Not a plugin point; it keeps HTTP codes, snake_case and zod in http-inbots-api.ts.
// Wire contract: task-testing/tester-b/cli-auth/contract.md rev 4.

export interface InbotsApi {
  startDeviceLogin(machineName: string, signal: AbortSignal): Promise<ApiResult<DeviceLogin>>;
  pollDeviceLogin(deviceCode: string, signal: AbortSignal): Promise<ApiResult<DeviceLoginPoll>>;
  revokeCliToken(token: string, signal: AbortSignal): Promise<ApiResult<CliTokenRevocation>>;
  listWorkspaces(token: string, signal: AbortSignal): Promise<ApiResult<Workspace[]>>;
  // Never retried by anyone: once the request may have reached the server, a retry can only get a 409.
  createAgent(token: string, request: CreateAgentRequest, signal: AbortSignal): Promise<ApiResult<AgentCreation>>;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

// unavailable: a network error, the 10 s timeout or a 5xx, so retryable. For createAgent only: the request
//   never left the machine (connection refused, or the host didn't resolve).
// rejected: a 4xx the adapter doesn't map to a domain status.
// malformed: a body that doesn't match the contract.
// sign_in_invalid: a 401 on a call carrying the CLI token; the user signs in again.
// outcome_unknown: createAgent only. The request may have reached the server (a 5xx, a timeout, an
//   unreadable 2xx, or Ctrl-C after sending, with reason "cancelled"), so the agent may exist.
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
