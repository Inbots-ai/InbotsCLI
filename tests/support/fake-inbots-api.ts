// Takes http-inbots-api's place in core tests: each method answers from its own script, in order, and
// every call is recorded so a test can assert what happened. No socket.
import type { Agent } from "../../src/ports/agent.ts";
import type {
  AgentCreation,
  AgentKeyRotation,
  DeliveryMark,
  WebhookClear,
  WebhookSet,
  ApiResult,
  CliTokenRevocation,
  DeviceLogin,
  DeviceLoginPoll,
  InbotsApi,
  Workspace,
} from "../../src/ports/inbots-api.ts";

/** A result, or a function for answers that need to act mid-call (abort the signal, throw). */
export type ScriptedAnswer<T> = ApiResult<T> | ((signal: AbortSignal) => ApiResult<T> | Promise<ApiResult<T>>);

export type InbotsApiScript = {
  startDeviceLogin?: ScriptedAnswer<DeviceLogin>[];
  pollDeviceLogin?: ScriptedAnswer<DeviceLoginPoll>[];
  revokeCliToken?: ScriptedAnswer<CliTokenRevocation>[];
  listWorkspaces?: ScriptedAnswer<Workspace[]>[];
  createAgent?: ScriptedAnswer<AgentCreation>[];
  listAgents?: ScriptedAnswer<Agent[]>[];
  setWebhook?: ScriptedAnswer<WebhookSet>[];
  clearWebhook?: ScriptedAnswer<WebhookClear>[];
  rotateAgentKey?: ScriptedAnswer<AgentKeyRotation>[];
  markDelivered?: ScriptedAnswer<DeliveryMark>[];
};

// argument: what identifies the call, never a key. The token for the sign-in and workspace calls; for
// createAgent the request as JSON; the workspace id for listAgents; "<agentId>" or "<agentId> <url>" for
// the other agent calls; the delivery id for markDelivered.
export type InbotsApiCall = { method: keyof InbotsApi; argument: string };

export type FakeInbotsApi = InbotsApi & { calls: InbotsApiCall[] };

export function fakeInbotsApi(script: InbotsApiScript = {}): FakeInbotsApi {
  const calls: InbotsApiCall[] = [];
  const answered: Record<keyof InbotsApi, number> = {
    startDeviceLogin: 0,
    pollDeviceLogin: 0,
    revokeCliToken: 0,
    listWorkspaces: 0,
    createAgent: 0,
    listAgents: 0,
    setWebhook: 0,
    clearWebhook: 0,
    rotateAgentKey: 0,
    markDelivered: 0,
  };

  async function answer<T>(method: keyof InbotsApi, argument: string, answers: ScriptedAnswer<T>[] | undefined, signal: AbortSignal) {
    calls.push({ method, argument });
    signal.throwIfAborted(); // the port throws AbortError once the signal has fired
    const next = answers?.[answered[method]++];
    if (next === undefined) throw new Error(`fakeInbotsApi: no scripted answer for ${method} call ${answered[method]}`);
    return typeof next === "function" ? next(signal) : next;
  }

  return {
    calls,
    startDeviceLogin: (machineName, signal) => answer("startDeviceLogin", machineName, script.startDeviceLogin, signal),
    pollDeviceLogin: (deviceCode, signal) => answer("pollDeviceLogin", deviceCode, script.pollDeviceLogin, signal),
    revokeCliToken: (token, signal) => answer("revokeCliToken", token, script.revokeCliToken, signal),
    listWorkspaces: (token, signal) => answer("listWorkspaces", token, script.listWorkspaces, signal),
    createAgent: (_token, request, signal) => answer("createAgent", JSON.stringify(request), script.createAgent, signal),
    listAgents: (_token, workspace, signal) => answer("listAgents", workspace.id, script.listAgents, signal),
    setWebhook: (_token, _workspace, agentId, url, signal) => answer("setWebhook", `${agentId} ${url}`, script.setWebhook, signal),
    clearWebhook: (_token, _workspace, agentId, ifUrl, signal) => answer("clearWebhook", `${agentId} ${ifUrl}`, script.clearWebhook, signal),
    rotateAgentKey: (_token, _workspace, agentId, signal) => answer("rotateAgentKey", agentId, script.rotateAgentKey, signal),
    markDelivered: (_agentKey, deliveryId, signal) => answer("markDelivered", deliveryId, script.markDelivered, signal),
  };
}
