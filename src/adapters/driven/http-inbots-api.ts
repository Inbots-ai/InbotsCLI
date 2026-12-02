// The Inbots server over HTTPS. Every wire detail stops here: routes, snake_case, HTTP codes and the zod
// checks against contract rev 4 (task-testing/tester-b/cli-auth/contract.md). Core sees only port types.
// The agent and delivery routes follow the listen design page; the server may still rename them.
import * as z from "zod/mini";
import type { Agent } from "../../ports/agent.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type {
  AgentCreation,
  AgentKeyIssue,
  AgentLookup,
  AgentWorkspace,
  DeliveryMark,
  WebhookSecretLookup,
  WebhookUpdate,
  ApiFailure,
  ApiResult,
  CliTokenRevocation,
  DeviceLogin,
  DeviceLoginPoll,
  InbotsApi,
  Workspace,
} from "../../ports/inbots-api.ts";

// ":id" in a path is filled from the call's pathId.
type Route = { method: "GET" | "POST" | "PATCH" | "DELETE"; path: `/api/${string}` };

const ROUTES = {
  startDeviceLogin: { method: "POST", path: "/api/cli/device" },
  pollDeviceLogin: { method: "POST", path: "/api/cli/device/token" },
  revokeCliToken: { method: "DELETE", path: "/api/cli/token" },
  listWorkspaces: { method: "GET", path: "/api/workspaces" },
  createAgent: { method: "POST", path: "/api/agents" },
  listAgents: { method: "GET", path: "/api/agents" },
  getAgent: { method: "GET", path: "/api/agents/:id" },
  getWebhookSecret: { method: "GET", path: "/api/agents/:id/webhook-secret" },
  setAgentWebhook: { method: "PATCH", path: "/api/agents/:id" },
  issueAgentKey: { method: "POST", path: "/api/agents/:id/api-key" },
  markDelivered: { method: "POST", path: "/api/deliveries/:id/delivered" },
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

const SERVER_AGENT = z.object({ id: z.string(), username: z.string(), description: z.nullable(z.string()), webhookUrl: z.nullable(z.string()) });
const AGENTS_BODY = success(z.array(SERVER_AGENT));
const ONE_AGENT_BODY = success(SERVER_AGENT);
const WEBHOOK_SECRET_BODY = success(z.object({ webhookSecret: z.nullable(z.string()) }));
const API_KEY_BODY = success(z.object({ apiKey: z.string() }));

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
      pathId?: string;
      headers?: Record<string, string>;
      secrets: string[]; // redacted from any reason
      mayHaveTakenEffect?: boolean; // createAgent: once sent, a lost answer is outcome_unknown, not unavailable
    },
    signal: AbortSignal,
    interpret: (reply: Reply) => ApiResult<T>,
  ): Promise<ApiResult<T>> {
    const route = ROUTES[name];
    const path = request.pathId === undefined ? route.path : route.path.replace(":id", encodeURIComponent(request.pathId));
    const url = new URL(path, options.baseUrl);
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

    createAgent: (token, { workspaceId, username, description }, signal) =>
      call<AgentCreation>(
        "createAgent",
        {
          token,
          headers: { "Inbots-Workspace": workspaceId },
          json: description === undefined ? { username } : { username, description },
          // The key arrives only in a 201, which is never a failure, so no reason can hold it.
          secrets: [token],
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
          return { ok: true, data: { status: "created", agent: parsed.data.data } };
        },
      ),

    listAgents: (token, workspace, signal) =>
      call<Agent[]>("listAgents", { token, headers: workspaceHeader(workspace.id), secrets: [token] }, signal, (reply) => {
        if (reply.status === 401) return signInInvalid(reply);
        if (!isSuccess(reply)) return rejectedOrMalformed("listAgents", reply);
        const parsed = AGENTS_BODY.safeParse(reply.body);
        if (!parsed.success) return malformed("listAgents", reply);
        return { ok: true, data: parsed.data.data.map((agent) => toAgent(agent, workspace)) };
      }),

    getAgent: (token, workspace, agentId, signal) =>
      call<AgentLookup>("getAgent", { token, pathId: agentId, headers: workspaceHeader(workspace.id), secrets: [token] }, signal, (reply) => {
        if (reply.status === 401) return signInInvalid(reply);
        if (reply.status === 404) return { ok: true, data: { status: "not_found" } };
        if (!isSuccess(reply)) return rejectedOrMalformed("getAgent", reply);
        const parsed = ONE_AGENT_BODY.safeParse(reply.body);
        if (!parsed.success) return malformed("getAgent", reply);
        return { ok: true, data: { status: "found", agent: toAgent(parsed.data.data, workspace) } };
      }),

    getWebhookSecret: (token, workspaceId, agentId, signal) =>
      call<WebhookSecretLookup>(
        "getWebhookSecret",
        { token, pathId: agentId, headers: workspaceHeader(workspaceId), secrets: [token] },
        signal,
        (reply) => {
          if (reply.status === 401) return signInInvalid(reply);
          if (reply.status === 404) return { ok: true, data: { status: "not_found" } };
          if (!isSuccess(reply)) return rejectedOrMalformed("getWebhookSecret", reply);
          const parsed = WEBHOOK_SECRET_BODY.safeParse(reply.body);
          if (!parsed.success) return malformed("getWebhookSecret", reply);
          const secret = parsed.data.data.webhookSecret;
          return { ok: true, data: secret === null || secret === "" ? { status: "not_set" } : { status: "found", secret } };
        },
      ),

    setAgentWebhook: (token, workspaceId, agentId, url, signal) =>
      call<WebhookUpdate>(
        "setAgentWebhook",
        { token, pathId: agentId, headers: workspaceHeader(workspaceId), json: { webhookUrl: url }, secrets: [token] },
        signal,
        (reply) => {
          if (reply.status === 401) return signInInvalid(reply);
          if (reply.status === 404) return { ok: true, data: { status: "not_found" } };
          if (!isSuccess(reply)) return rejectedOrMalformed("setAgentWebhook", reply);
          return { ok: true, data: { status: "updated" } };
        },
      ),

    issueAgentKey: (token, workspaceId, agentId, signal) =>
      call<AgentKeyIssue>(
        "issueAgentKey",
        // The key arrives only in a 2xx, which is never a failure, so no reason can hold it.
        { token, pathId: agentId, headers: workspaceHeader(workspaceId), secrets: [token], mayHaveTakenEffect: true },
        signal,
        (reply) => {
          if (reply.status === 401) return signInInvalid(reply);
          if (reply.status === 404) return { ok: true, data: { status: "not_found" } };
          if (!isSuccess(reply)) return rejectedOrMalformed("issueAgentKey", reply);
          const parsed = API_KEY_BODY.safeParse(reply.body);
          if (!parsed.success) {
            // A 2xx means the server acted: the old key is likely dead and the new one didn't arrive.
            const { method, path } = ROUTES.issueAgentKey;
            return failure("outcome_unknown", `${method} ${path} answered HTTP ${reply.status} with a body outside the contract`);
          }
          return { ok: true, data: { status: "issued", apiKey: parsed.data.data.apiKey } };
        },
      ),

    markDelivered: (agentKey, deliveryId, signal) =>
      call<DeliveryMark>("markDelivered", { token: agentKey, pathId: deliveryId, secrets: [agentKey] }, signal, (reply) => {
        if (reply.status === 401) return { ok: true, data: { status: "key_rejected" } };
        if (reply.status === 404) return { ok: true, data: { status: "not_found" } };
        if (!isSuccess(reply)) return rejectedOrMalformed("markDelivered", reply);
        return { ok: true, data: { status: "marked" } };
      }),
  };
}

function workspaceHeader(workspaceId: string): Record<string, string> {
  return { "Inbots-Workspace": workspaceId };
}

function toAgent(agent: z.infer<typeof SERVER_AGENT>, workspace: AgentWorkspace): Agent {
  return { id: agent.id, username: agent.username, description: agent.description, workspace, webhookUrl: agent.webhookUrl };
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
