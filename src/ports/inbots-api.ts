// The server boundary: every call core can make to Inbots, and what each returns.
// Not a plugin point; it keeps HTTP codes, snake_case and zod in http-inbots-api.ts.
// Wire contract: task-testing/tester-b/cli-auth/contract.md rev 2.

export interface InbotsApi {
  startDeviceLogin(machineName: string, signal: AbortSignal): Promise<ApiResult<DeviceLogin>>;
  pollDeviceLogin(deviceCode: string, signal: AbortSignal): Promise<ApiResult<DeviceLoginPoll>>;
  revokeCliToken(token: string, signal: AbortSignal): Promise<ApiResult<CliTokenRevocation>>;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

// unavailable: a network error, the 10 s timeout or a 5xx, so retryable.
// rejected: a 4xx the adapter doesn't map to a domain status.
// malformed: a body that doesn't match the contract.
export type ApiFailure = { type: "unavailable" | "rejected" | "malformed"; reason: string };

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
