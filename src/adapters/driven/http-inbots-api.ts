// The Inbots server over HTTPS. Every wire detail stops here: routes, snake_case, HTTP codes and the zod
// checks against contract rev 4 (task-testing/tester-b/cli-auth/contract.md). Core sees only port types.
import * as z from "zod/mini";
import type { DebugLog } from "../../ports/debug-log.ts";
import type {
  AgentCreation,
  ApiFailure,
  ApiResult,
  CliTokenRevocation,
  DeviceLogin,
  DeviceLoginPoll,
  InbotsApi,
  Workspace,
} from "../../ports/inbots-api.ts";

type Route = { method: "GET" | "POST" | "DELETE"; path: `/api/${string}` };

const ROUTES = {
  startDeviceLogin: { method: "POST", path: "/api/cli/device" },
  pollDeviceLogin: { method: "POST", path: "/api/cli/device/token" },
  revokeCliToken: { method: "DELETE", path: "/api/cli/token" },
  listWorkspaces: { method: "GET", path: "/api/workspaces" },
  createAgent: { method: "POST", path: "/api/agents" },
} as const satisfies Record<keyof InbotsApi, Route>; // tsc fails if a port method has no route

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const success = <T extends z.core.SomeType>(data: T) => z.object({ success: z.literal(true), data });
const ERROR_BODY = z.object({ success: z.literal(false), error: z.string() });
const DEVICE_LOGIN_BODY = success(
  z.object({
    device_code: z.string(),
    user_code: z.string(),
    verification_uri: z.string(),
    interval: z.number().check(z.positive()),
    expires_in: z.number().check(z.positive()),
  }),
);
// An unknown status, such as the dropped slow_down, fails the parse and becomes malformed.
const POLL_BODY = success(
  z.discriminatedUnion("status", [
    z.object({ status: z.literal("pending") }),
    z.object({ status: z.literal("expired") }),
    z.object({
      status: z.literal("approved"),
      token: z.string(),
      user: z.object({ id: z.string(), username: z.string(), email: z.string() }),
    }),
  ]),
);
const REVOKE_BODY = success(z.object({ revoked: z.literal(true) }));
// Only the fields the port needs; zod drops the rest, so a new dashboard field changes nothing here.
const WORKSPACES_BODY = success(z.array(z.object({ id: z.string(), name: z.string(), role: z.enum(["owner", "member"]) })));
const AGENT_BODY = success(
  z.object({ id: z.string(), username: z.string(), description: z.nullable(z.string()), apiKey: z.string() }),
);

// Errors that mean the request never left this machine. Anything else after fetch starts may have reached
// the server, which matters for createAgent: the agent is committed before the answer is written.
const NEVER_SENT_CODES = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"];

type Reply = { status: number; body: unknown };

export function createHttpInbotsApi(options: {
  baseUrl: string;
  userAgent: string;
  debug: DebugLog;
  requestTimeoutMs?: number;
}): InbotsApi {
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  async function call<T>(
    name: keyof InbotsApi,
    request: {
      json?: object;
      token?: string;
      headers?: Record<string, string>;
      secrets: string[]; // redacted from any reason; interpret may add to it
      mayHaveTakenEffect?: boolean; // createAgent: once sent, a lost answer is outcome_unknown, not unavailable
    },
    signal: AbortSignal,
    interpret: (reply: Reply) => ApiResult<T>,
  ): Promise<ApiResult<T>> {
    const route = ROUTES[name];
    const url = new URL(route.path, options.baseUrl);
    const startedAt = performance.now();
    let status: number | undefined;
    let result: ApiResult<T>;
    signal.throwIfAborted(); // Ctrl-C before sending: nothing happened, so AbortError as for every call
    try {
      const response = await fetch(url, {
        method: route.method,
        headers: {
          "User-Agent": options.userAgent,
          ...(request.json === undefined ? {} : { "Content-Type": "application/json" }),
          ...(request.token === undefined ? {} : { Authorization: `Bearer ${request.token}` }),
          ...request.headers,
        },
        body: request.json === undefined ? undefined : JSON.stringify(request.json),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      status = response.status;
      const reply = { status, body: parseJson(await response.text()) };
      if (status >= 500) {
        const reason = `${route.method} ${route.path} answered HTTP ${status}${errorSuffix(reply)}`;
        result = failure(request.mayHaveTakenEffect ? "outcome_unknown" : "unavailable", reason);
      } else {
        result = interpret(reply);
      }
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const reason = timedOut ? `${url.host} didn't answer within ${timeoutMs / 1000} s` : `couldn't reach ${url.host}${networkCode(error)}`;
      if (!request.mayHaveTakenEffect) {
        signal.throwIfAborted(); // Ctrl-C is the caller's to handle, not a failure
        result = unavailable(reason);
      } else if (signal.aborted) {
        result = failure("outcome_unknown", "cancelled");
      } else {
        result = failure(!timedOut && NEVER_SENT_CODES.includes(networkErrorCode(error) ?? "") ? "unavailable" : "outcome_unknown", reason);
      }
    }
    // The server never echoes the token or device code, but a reason is shown to the user, so make sure.
    if (!result.ok) result = { ok: false, failure: { ...result.failure, reason: redact(result.failure.reason, request.secrets) } };
    options.debug("http.response", {
      method: route.method,
      path: route.path,
      ...(status === undefined ? {} : { status }),
      ms: Math.round(performance.now() - startedAt),
      result: result.ok ? "ok" : result.failure.type,
      ...(result.ok ? {} : { reason: result.failure.reason }),
    });
    return result;
  }

  function malformed(name: keyof InbotsApi, reply: Reply): ApiResult<never> {
    const { method, path } = ROUTES[name];
    return failure("malformed", `${method} ${path} answered HTTP ${reply.status} with a body outside the contract`);
  }

  /** A 4xx no method maps to a domain status: rejected, with the server's error. */
  function rejectedOrMalformed(name: keyof InbotsApi, reply: Reply): ApiResult<never> {
    const error = ERROR_BODY.safeParse(reply.body);
    if (reply.status < 400 || !error.success) return malformed(name, reply);
    return failure("rejected", `HTTP ${reply.status}: ${error.data.error}`);
  }

  /** 401 on a call carrying the CLI token: the stored sign-in no longer works. */
  function signInInvalid(reply: Reply): ApiResult<never> {
    return failure("sign_in_invalid", `HTTP 401${errorSuffix(reply)}`);
  }

  return {
    startDeviceLogin: (machineName, signal) =>
      call<DeviceLogin>("startDeviceLogin", { json: { machineName }, secrets: [] }, signal, (reply) => {
        if (!isSuccess(reply)) return rejectedOrMalformed("startDeviceLogin", reply);
        const parsed = DEVICE_LOGIN_BODY.safeParse(reply.body);
        if (!parsed.success) return malformed("startDeviceLogin", reply);
        const data = parsed.data.data;
        return {
          ok: true,
          data: {
            deviceCode: data.device_code,
            userCode: data.user_code,
            verificationUri: data.verification_uri,
            intervalSeconds: data.interval,
            expiresInSeconds: data.expires_in,
          },
        };
      }),

    pollDeviceLogin: (deviceCode, signal) =>
      call<DeviceLoginPoll>("pollDeviceLogin", { json: { device_code: deviceCode }, secrets: [deviceCode] }, signal, (reply) => {
        if (reply.status === 404 || reply.status === 409) {
          // Unknown code, or a login already completed: terminal, and the user starts again.
          const error = ERROR_BODY.safeParse(reply.body);
          if (!error.success) return malformed("pollDeviceLogin", reply);
          return { ok: true, data: { status: "cannot_continue", reason: error.data.error } };
        }
        if (!isSuccess(reply)) return rejectedOrMalformed("pollDeviceLogin", reply);
        const parsed = POLL_BODY.safeParse(reply.body);
        if (!parsed.success) return malformed("pollDeviceLogin", reply);
        const poll = parsed.data.data;
        if (poll.status !== "approved") return { ok: true, data: { status: poll.status } };
        return { ok: true, data: { status: "approved", signIn: { token: poll.token, user: poll.user } } };
      }),

    revokeCliToken: (token, signal) =>
      call<CliTokenRevocation>("revokeCliToken", { token, secrets: [token] }, signal, (reply) => {
        // 401: missing, unknown, expired or already revoked. Signed out either way.
        if (reply.status === 401) return { ok: true, data: { status: "already_invalid" } };
        if (!isSuccess(reply)) return rejectedOrMalformed("revokeCliToken", reply);
        if (!REVOKE_BODY.safeParse(reply.body).success) return malformed("revokeCliToken", reply);
        return { ok: true, data: { status: "revoked" } };
      }),

    listWorkspaces: (token, signal) =>
      call<Workspace[]>("listWorkspaces", { token, secrets: [token] }, signal, (reply) => {
        if (reply.status === 401) return signInInvalid(reply);
        if (!isSuccess(reply)) return rejectedOrMalformed("listWorkspaces", reply);
        const parsed = WORKSPACES_BODY.safeParse(reply.body);
        if (!parsed.success) return malformed("listWorkspaces", reply);
        return { ok: true, data: parsed.data.data };
      }),

    createAgent: (token, { workspaceId, username, description }, signal) => {
      const secrets = [token];
      return call<AgentCreation>(
        "createAgent",
        {
          token,
          headers: { "Inbots-Workspace": workspaceId },
          json: description === undefined ? { username } : { username, description },
          secrets,
          mayHaveTakenEffect: true,
        },
        signal,
        (reply) => {
          if (reply.status === 401) return signInInvalid(reply);
          const message = ERROR_BODY.safeParse(reply.body);
          if (message.success && reply.status === 400) return { ok: true, data: { status: "invalid", message: message.data.error } };
          if (message.success && reply.status === 404) return { ok: true, data: { status: "workspace_not_found", message: message.data.error } };
          if (message.success && reply.status === 409) return { ok: true, data: { status: "name_taken", message: message.data.error } };
          if (!isSuccess(reply)) return rejectedOrMalformed("createAgent", reply);
          const parsed = AGENT_BODY.safeParse(reply.body);
          if (!parsed.success || reply.status !== 201) {
            // A 2xx means the server acted, so the agent likely exists but its key didn't arrive.
            const { method, path } = ROUTES.createAgent;
            return failure("outcome_unknown", `${method} ${path} answered HTTP ${reply.status} with a body outside the contract`);
          }
          const { id, username: name, description: text, apiKey } = parsed.data.data;
          secrets.push(apiKey);
          return { ok: true, data: { status: "created", agent: { id, username: name, description: text, apiKey } } };
        },
      );
    },
  };
}

function redact(reason: string, secrets: string[]): string {
  return secrets.reduce((text, secret) => (secret === "" ? text : text.replaceAll(secret, "<redacted>")), reason);
}

function isSuccess(reply: Reply): boolean {
  return reply.status >= 200 && reply.status < 300;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorSuffix(reply: Reply): string {
  const error = ERROR_BODY.safeParse(reply.body);
  return error.success ? `: ${error.data.error}` : "";
}

/** " (ECONNREFUSED)" from fetch's TypeError cause, when Node gives one. */
function networkCode(error: unknown): string {
  const code = networkErrorCode(error);
  return code === undefined ? "" : ` (${code})`;
}

function networkErrorCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === "string" ? cause.code : undefined;
}

function unavailable(reason: string): ApiResult<never> {
  return failure("unavailable", reason);
}

function failure(type: ApiFailure["type"], reason: string): ApiResult<never> {
  return { ok: false, failure: { type, reason } };
}
