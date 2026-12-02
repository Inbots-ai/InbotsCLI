import assert from "node:assert/strict";
import { test } from "node:test";
import { setUpAgent, type SetUpAgentRequest } from "../../src/core/agent/set-up-agent.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../src/core/stored-cli-sign-in.ts";
import type { Agent } from "../../src/ports/agent.ts";
import type { ListenerInfo } from "../../src/ports/listener-lock.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../support/fake-inbots-api.ts";
import { fakeListenerLock } from "../support/fake-listener-lock.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const SIGN_IN = { token: "inb_cli_secret", user: { id: "u1", username: "ada", email: "ada@example.com" } };
const SIGNING_SECRET = "whsec_0123456789abcdef";
const NEW_KEY = "inb_agent_new_key_0123";
const WORKSPACE = { id: "w1", name: "Research" };
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: WORKSPACE, webhookUrl: null };
const LISTENER: ListenerInfo = { instanceId: "i1", pid: 42, port: 7777, controlPort: 50123, url: "https://abc.ngrok.app", startedAt: "2026-12-02T00:00:00Z" };

const FOUND: InbotsApiScript = {
  listWorkspaces: [{ ok: true, data: [{ id: "w1", name: "Research", role: "owner" }] }],
  listAgents: [{ ok: true, data: [BOT] }],
  getWebhookSecret: [{ ok: true, data: { status: "found", secret: SIGNING_SECRET } }],
};

function setUp(script: InbotsApiScript, options: { listener?: ListenerInfo } = {}) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore({ [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn(SIGN_IN) });
  const signingSecrets = fakeSecretStore({}, { type: "file", path: "/home/ada/.inbots/credentials.json" });
  const inbox = fakeAgentInbox();
  const lock = fakeListenerLock(options.listener);
  const debug = fakeDebugLog();
  const run = async (request: Partial<SetUpAgentRequest> = {}) => {
    try {
      return await setUpAgent(
        { api, secrets, signingSecrets, inbox, lock, debug: debug.log },
        { workspaceId: "w1", agent: "research-bot", newKey: false, ...request },
        new AbortController().signal,
      );
    } finally {
      debug.assertNoSecrets([SIGN_IN.token, SIGNING_SECRET, NEW_KEY]);
      assert.ok(secrets.calls.every((call) => call.method === "read"), "the CLI sign-in is only ever read");
    }
  };
  return { api, signingSecrets, inbox, lock, run };
}

test("with no listener running: saves the secret and the agent, turns no webhook on, issues no key", async () => {
  const { api, signingSecrets, inbox, run } = setUp(FOUND);
  assert.deepEqual(await run(), { status: "set_up", agent: BOT, webhook: "listener_not_running" });
  assert.equal(signingSecrets.secrets.get("agent:a1:webhook"), SIGNING_SECRET);
  assert.deepEqual(inbox.agents.get("a1"), BOT);
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents", "getWebhookSecret"]);
});

test("with a listener running: turns the webhook on at <listener url>/hooks/<id>", async () => {
  const { api, run } = setUp({ ...FOUND, setAgentWebhook: [{ ok: true, data: { status: "updated" } }] }, { listener: LISTENER });
  assert.deepEqual(await run({ agent: "a1" }), { status: "set_up", agent: BOT, webhook: "on" });
  assert.deepEqual(api.calls.at(-1), { method: "setAgentWebhook", argument: "a1 https://abc.ngrok.app/hooks/a1" });
});

test("--new-key asks for the key last, after the secret, the inbox and the webhook", async () => {
  const { api, inbox, run } = setUp(
    { ...FOUND, setAgentWebhook: [{ ok: true, data: { status: "updated" } }], issueAgentKey: [{ ok: true, data: { status: "issued", apiKey: NEW_KEY } }] },
    { listener: LISTENER },
  );
  assert.deepEqual(await run({ newKey: true }), { status: "set_up", agent: BOT, webhook: "on", apiKey: NEW_KEY });
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents", "getWebhookSecret", "setAgentWebhook", "issueAgentKey"]);
  assert.deepEqual(inbox.calls.map((call) => call.method), ["saveAgent"]);
});

test("a failure before the key never asks for one, so the old key keeps working", async () => {
  const failure = { type: "unavailable" as const, reason: "down" };
  const { api, run } = setUp({ ...FOUND, setAgentWebhook: [{ ok: false, failure }] }, { listener: LISTENER });
  assert.deepEqual(await run({ newKey: true }), { status: "failed", step: "webhook", failure });
  assert.ok(!api.calls.some((call) => call.method === "issueAgentKey"));
});

test("a lost answer to the new-key request is key_outcome_unknown, never retried", async () => {
  const { api, run } = setUp({ ...FOUND, issueAgentKey: [{ ok: false, failure: { type: "outcome_unknown", reason: "timeout" } }] });
  assert.deepEqual(await run({ newKey: true }), { status: "key_outcome_unknown", agent: BOT });
  assert.equal(api.calls.filter((call) => call.method === "issueAgentKey").length, 1);
});

test("an unknown workspace or agent stops before anything is saved", async () => {
  const noWorkspace = setUp({ listWorkspaces: [{ ok: true, data: [] }] });
  assert.deepEqual(await noWorkspace.run(), { status: "workspace_not_found" });
  const noAgent = setUp({ listWorkspaces: FOUND.listWorkspaces, listAgents: [{ ok: true, data: [] }] });
  assert.deepEqual(await noAgent.run(), { status: "not_found" });
  assert.equal(noAgent.signingSecrets.calls.length + noAgent.inbox.calls.length, 0);
});

test("a server with no signing secret for the agent is secret_not_set, and nothing is saved", async () => {
  const { signingSecrets, inbox, run } = setUp({ ...FOUND, getWebhookSecret: [{ ok: true, data: { status: "not_set" } }] });
  assert.deepEqual(await run(), { status: "secret_not_set" });
  assert.equal(signingSecrets.calls.length + inbox.calls.length, 0);
});

test("a secret or inbox that can't be written is not_saved with its reason, and the server is left alone", async () => {
  const { api, signingSecrets, run } = setUp(FOUND, { listener: LISTENER });
  signingSecrets.fail.write = new Error("credentials.json is being changed by another inbots command");
  assert.deepEqual(await run({ newKey: true }), { status: "not_saved", reason: "credentials.json is being changed by another inbots command" });
  assert.ok(!api.calls.some((call) => call.method === "setAgentWebhook" || call.method === "issueAgentKey"));
});

test("each server failure names the step that broke", async () => {
  const failure = { type: "sign_in_invalid" as const, reason: "401" };
  const find = setUp({ listWorkspaces: [{ ok: false, failure }] });
  assert.deepEqual(await find.run(), { status: "failed", step: "find", failure });
  const secret = setUp({ ...FOUND, getWebhookSecret: [{ ok: false, failure }] });
  assert.deepEqual(await secret.run(), { status: "failed", step: "secret", failure });
  const key = setUp({ ...FOUND, issueAgentKey: [{ ok: false, failure }] });
  assert.deepEqual(await key.run({ newKey: true }), { status: "failed", step: "new_key", failure });
});

test("an agent deleted on the server mid-setup is not_found at the webhook or the new-key step", async () => {
  const atWebhook = setUp({ ...FOUND, setAgentWebhook: [{ ok: true, data: { status: "not_found" } }] }, { listener: LISTENER });
  assert.deepEqual(await atWebhook.run({ newKey: true }), { status: "not_found" });
  assert.ok(!atWebhook.api.calls.some((call) => call.method === "issueAgentKey"));
  const atKey = setUp({ ...FOUND, issueAgentKey: [{ ok: true, data: { status: "not_found" } }] });
  assert.deepEqual(await atKey.run({ newKey: true }), { status: "not_found" });
});

test("an unreadable sign-in is sign_in_unreadable, and nothing is called", async () => {
  const api = fakeInbotsApi({});
  const secrets = fakeSecretStore({ [CLI_SIGN_IN_SECRET_NAME]: "not a sign-in" });
  const outcome = await setUpAgent(
    { api, secrets, signingSecrets: fakeSecretStore(), inbox: fakeAgentInbox(), lock: fakeListenerLock(), debug: () => {} },
    { workspaceId: "w1", agent: "research-bot", newKey: true },
    new AbortController().signal,
  );
  assert.equal(outcome.status, "sign_in_unreadable");
  assert.equal(api.calls.length, 0);
});

test("Ctrl-C while saving the secret rejects with AbortError instead of reporting not_saved", async () => {
  const { signingSecrets, run } = setUp(FOUND);
  const abort = new Error("aborted");
  abort.name = "AbortError";
  signingSecrets.fail.write = abort;
  await assert.rejects(run(), { name: "AbortError" });
});

test("an inbox that can't be written is not_saved, though the secret was saved; a rerun is safe", async () => {
  const { inbox, signingSecrets, run } = setUp(FOUND);
  inbox.fail.saveAgent = new Error("couldn't write ~/.inbots/agents/a1/agent.json (ENOSPC)");
  assert.deepEqual(await run(), { status: "not_saved", reason: "couldn't write ~/.inbots/agents/a1/agent.json (ENOSPC)" });
  assert.equal(signingSecrets.secrets.get("agent:a1:webhook"), SIGNING_SECRET);
});

test("a lock that can't be read fails loudly rather than skipping the webhook", async () => {
  const { lock, run } = setUp(FOUND);
  lock.fail.readState = new Error("couldn't read ~/.inbots/listener.lock (EACCES)");
  await assert.rejects(run(), { message: "couldn't read ~/.inbots/listener.lock (EACCES)" });
});

test("an agent deleted between the list and the secret is not_found, and nothing is saved", async () => {
  const { signingSecrets, inbox, run } = setUp({ ...FOUND, getWebhookSecret: [{ ok: true, data: { status: "not_found" } }] });
  assert.deepEqual(await run(), { status: "not_found" });
  assert.equal(signingSecrets.calls.length + inbox.calls.length, 0);
});
