// Takes http-inbots-api's place in core tests: each method answers from its own script, in order, and
// every call is recorded so a test can assert what happened. No socket.
import type { Agent } from "../../src/ports/agent.ts";
import type {
  AgentCreation,
  AgentKeyIssue,
  AgentLookup,
  DeliveryMark,
  WebhookSecretLookup,
  WebhookUpdate,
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
  getAgent?: ScriptedAnswer<AgentLookup>[];
  getWebhookSecret?: ScriptedAnswer<WebhookSecretLookup>[];
  setAgentWebhook?: ScriptedAnswer<WebhookUpdate>[];
  issueAgentKey?: ScriptedAnswer<AgentKeyIssue>[];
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
    getAgent: 0,
    getWebhookSecret: 0,
    setAgentWebhook: 0,
    issueAgentKey: 0,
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
    getAgent: (_token, _workspace, agentId, signal) => answer("getAgent", agentId, script.getAgent, signal),
    getWebhookSecret: (_token, _workspaceId, agentId, signal) => answer("getWebhookSecret", agentId, script.getWebhookSecret, signal),
    setAgentWebhook: (_token, _workspaceId, agentId, url, signal) => answer("setAgentWebhook", `${agentId} ${url}`, script.setAgentWebhook, signal),
    issueAgentKey: (_token, _workspaceId, agentId, signal) => answer("issueAgentKey", agentId, script.issueAgentKey, signal),
    markDelivered: (_agentKey, deliveryId, signal) => answer("markDelivered", deliveryId, script.markDelivered, signal),
  };
}
