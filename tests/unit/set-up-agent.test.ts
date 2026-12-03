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
};
const SET: InbotsApiScript = { ...FOUND, setWebhook: [{ ok: true, data: { status: "set", secret: SIGNING_SECRET } }] };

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
        { agentId: "a1", newKey: false, ...request },
        new AbortController().signal,
      );
    } finally {
      debug.assertNoSecrets([SIGN_IN.token, SIGNING_SECRET, NEW_KEY]);
      assert.ok(secrets.calls.every((call) => call.method === "read"), "the CLI sign-in is only ever read");
    }
  };
  return { api, signingSecrets, inbox, lock, debug, run };
}

test("with no listener running: saves the agent only; no webhook, no secret, no key", async () => {
  const { api, signingSecrets, inbox, run } = setUp(FOUND);
  assert.deepEqual(await run(), { status: "set_up", agent: BOT, webhook: "listener_not_running" });
  assert.deepEqual(inbox.agents.get("a1"), BOT);
  assert.equal(signingSecrets.calls.length, 0, "the listener's start writes the secret");
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents"]);
});

test("with a listener running: points the webhook at <listener url>/hooks/<id>, saves the secret it returns, and names the listener URL", async () => {
  const { api, signingSecrets, run } = setUp(SET, { listener: LISTENER });
  assert.deepEqual(await run(), { status: "set_up", agent: BOT, webhook: "on", listenerUrl: "https://abc.ngrok.app" });
  assert.deepEqual(api.calls.at(-1), { method: "setWebhook", argument: "a1 https://abc.ngrok.app/hooks/a1" });
  assert.equal(signingSecrets.secrets.get("agent:a1:webhook"), SIGNING_SECRET);
});

test("--new-key rotates the key last, after the inbox, the webhook and the secret", async () => {
  const { api, inbox, signingSecrets, run } = setUp({ ...SET, rotateAgentKey: [{ ok: true, data: { status: "issued", apiKey: NEW_KEY } }] }, { listener: LISTENER });
  assert.deepEqual(await run({ newKey: true }), { status: "set_up", agent: BOT, webhook: "on", listenerUrl: "https://abc.ngrok.app", apiKey: NEW_KEY });
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents", "setWebhook", "rotateAgentKey"]);
  assert.deepEqual(inbox.calls.map((call) => call.method), ["saveAgent"]);
  assert.deepEqual(signingSecrets.calls.map((call) => call.method), ["write"]);
});

test("--new-key with no listener running still rotates the key", async () => {
  const { api, run } = setUp({ ...FOUND, rotateAgentKey: [{ ok: true, data: { status: "issued", apiKey: NEW_KEY } }] });
  assert.deepEqual(await run({ newKey: true }), { status: "set_up", agent: BOT, webhook: "listener_not_running", apiKey: NEW_KEY });
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents", "rotateAgentKey"]);
});

test("a failure before the key never asks for one, so the old key keeps working", async () => {
  const failure = { type: "unavailable" as const, reason: "down" };
  const { api, signingSecrets, run } = setUp({ ...FOUND, setWebhook: [{ ok: false, failure }] }, { listener: LISTENER });
  assert.deepEqual(await run({ newKey: true }), { status: "failed", step: "webhook", agent: BOT, failure });
  assert.ok(!api.calls.some((call) => call.method === "rotateAgentKey"));
  assert.equal(signingSecrets.calls.length, 0);
});

test("a lost answer to the new-key request is key_outcome_unknown, never retried", async () => {
  const { api, run } = setUp({ ...FOUND, rotateAgentKey: [{ ok: false, failure: { type: "outcome_unknown", reason: "timeout" } }] });
  assert.deepEqual(await run({ newKey: true }), { status: "key_outcome_unknown", agent: BOT });
  assert.equal(api.calls.filter((call) => call.method === "rotateAgentKey").length, 1);
});

test("an agent in none of your workspaces is not_found at find, before anything is saved", async () => {
  const noWorkspace = setUp({ listWorkspaces: [{ ok: true, data: [] }] });
  assert.deepEqual(await noWorkspace.run(), { status: "not_found", step: "find" });
  const noAgent = setUp({ listWorkspaces: FOUND.listWorkspaces, listAgents: [{ ok: true, data: [] }] });
  assert.deepEqual(await noAgent.run(), { status: "not_found", step: "find" });
  assert.equal(noAgent.signingSecrets.calls.length + noAgent.inbox.calls.length, 0);
});

test("setup needs only the agent id: it finds the agent in a later workspace and saves it with that workspace", async () => {
  const ops = { id: "w2", name: "Ops" };
  const opsBot: Agent = { ...BOT, id: "a9", username: "ops-bot", workspace: ops };
  const { api, inbox, run } = setUp({
    listWorkspaces: [{ ok: true, data: [{ id: "w1", name: "Research", role: "owner" }, { ...ops, role: "member" }] }],
    listAgents: [{ ok: true, data: [BOT] }, { ok: true, data: [opsBot] }],
  });
  assert.deepEqual(await run({ agentId: "a9" }), { status: "set_up", agent: opsBot, webhook: "listener_not_running" });
  assert.deepEqual(inbox.agents.get("a9"), opsBot);
  assert.deepEqual(api.calls.map(({ method, argument }) => `${method} ${argument}`), ["listWorkspaces inb_cli_secret", "listAgents w1", "listAgents w2"]);
});

test("a webhook the server refuses (archived since the list) is refused with its message; no secret, no key", async () => {
  const message = "This agent is archived. Restore it first.";
  const { api, signingSecrets, run } = setUp({ ...FOUND, setWebhook: [{ ok: true, data: { status: "refused", message } }] }, { listener: LISTENER });
  assert.deepEqual(await run({ newKey: true }), { status: "refused", step: "webhook", agent: BOT, message });
  assert.equal(signingSecrets.calls.length, 0);
  assert.ok(!api.calls.some((call) => call.method === "rotateAgentKey"));
});

test("a key rotation the server refuses is refused with its message", async () => {
  const message = "This agent is archived";
  const { run } = setUp({ ...FOUND, rotateAgentKey: [{ ok: true, data: { status: "refused", message } }] });
  assert.deepEqual(await run({ newKey: true }), { status: "refused", step: "new_key", agent: BOT, message });
});

test("a secret that can't be written after the webhook is set is not_saved, and the key isn't rotated", async () => {
  const { api, signingSecrets, run } = setUp(SET, { listener: LISTENER });
  signingSecrets.fail.write = new Error("credentials.json is being changed by another inbots command");
  assert.deepEqual(await run({ newKey: true }), {
    status: "not_saved",
    step: "secret",
    agent: BOT,
    reason: "an unexpected error (INBOTS_DEBUG=1 shows it)",
  });
  assert.ok(!api.calls.some((call) => call.method === "rotateAgentKey"));
});

test("an inbox that can't be written is not_saved, and the server is left alone", async () => {
  const { api, inbox, run } = setUp(FOUND, { listener: LISTENER });
  inbox.fail.saveAgent = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  assert.deepEqual(await run({ newKey: true }), { status: "not_saved", step: "inbox", agent: BOT, reason: "the disk is full" });
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents"]);
});

test("each server failure names the step that broke", async () => {
  const failure = { type: "sign_in_invalid" as const, reason: "401" };
  const find = setUp({ listWorkspaces: [{ ok: false, failure }] });
  assert.deepEqual(await find.run(), { status: "failed", step: "find", failure });
  const webhook = setUp({ ...FOUND, setWebhook: [{ ok: false, failure }] }, { listener: LISTENER });
  assert.deepEqual(await webhook.run(), { status: "failed", step: "webhook", agent: BOT, failure });
  const key = setUp({ ...FOUND, rotateAgentKey: [{ ok: false, failure }] });
  assert.deepEqual(await key.run({ newKey: true }), { status: "failed", step: "new_key", agent: BOT, failure });
});

test("an agent deleted on the server mid-setup is not_found at the webhook or the new-key step", async () => {
  const atWebhook = setUp({ ...FOUND, setWebhook: [{ ok: true, data: { status: "not_found" } }] }, { listener: LISTENER });
  assert.deepEqual(await atWebhook.run({ newKey: true }), { status: "not_found", step: "webhook", agent: BOT });
  assert.ok(!atWebhook.api.calls.some((call) => call.method === "rotateAgentKey"));
  const atKey = setUp({ ...FOUND, rotateAgentKey: [{ ok: true, data: { status: "not_found" } }] });
  assert.deepEqual(await atKey.run({ newKey: true }), { status: "not_found", step: "new_key", agent: BOT });
});

test("an unreadable sign-in is sign_in_unreadable, and nothing is called", async () => {
  const api = fakeInbotsApi({});
  const secrets = fakeSecretStore({ [CLI_SIGN_IN_SECRET_NAME]: "not a sign-in" });
  const outcome = await setUpAgent(
    { api, secrets, signingSecrets: fakeSecretStore(), inbox: fakeAgentInbox(), lock: fakeListenerLock(), debug: () => {} },
    { agentId: "a1", newKey: true },
    new AbortController().signal,
  );
  assert.equal(outcome.status, "sign_in_unreadable");
  assert.equal(api.calls.length, 0);
});

test("Ctrl-C while saving the inbox or the secret rejects with AbortError instead of reporting not_saved", async () => {
  const abort = new Error("aborted");
  abort.name = "AbortError";
  const atInbox = setUp(FOUND);
  atInbox.inbox.fail.saveAgent = abort;
  await assert.rejects(atInbox.run(), { name: "AbortError" });
  const atSecret = setUp(SET, { listener: LISTENER });
  atSecret.signingSecrets.fail.write = abort;
  await assert.rejects(atSecret.run(), { name: "AbortError" });
});

test("a lock that can't be read fails loudly rather than skipping the webhook", async () => {
  const { lock, run } = setUp(FOUND);
  lock.fail.readState = new Error("couldn't read ~/.inbots/listener.lock (EACCES)");
  await assert.rejects(run(), { message: "couldn't read ~/.inbots/listener.lock (EACCES)" });
});

test("an archived agent is archived, and nothing is saved or called after the list", async () => {
  const { api, inbox, signingSecrets, run } = setUp(
    { listWorkspaces: FOUND.listWorkspaces, listAgents: [{ ok: true, data: [{ ...BOT, archived: true }] }] },
    { listener: LISTENER },
  );
  assert.deepEqual(await run({ newKey: true }), { status: "archived", agent: BOT });
  assert.equal(inbox.calls.length + signingSecrets.calls.length, 0);
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces", "listAgents"]);
});

test("the agent saved to agent.json never carries the server's archived flag", async () => {
  const { inbox, run } = setUp({ listWorkspaces: FOUND.listWorkspaces, listAgents: [{ ok: true, data: [{ ...BOT, archived: false }] }] });
  await run();
  assert.deepEqual(inbox.agents.get("a1"), BOT);
});

test("a disk error with a path becomes plain words from its code; the path goes only to debug", async () => {
  const fsError = (code: string) => Object.assign(new Error(`${code}: oops, open '/Users/ada/.inbots/agents/a1/agent.json'`), { code });
  const cases: [string, string][] = [
    ["EACCES", "permission denied"],
    ["EPERM", "permission denied"],
    ["ENOSPC", "the disk is full"],
    ["EROFS", "the disk is read-only"],
    ["EIO", "EIO"],
  ];
  for (const [code, words] of cases) {
    const { inbox, debug, run } = setUp(FOUND);
    inbox.fail.saveAgent = fsError(code);
    assert.deepEqual(await run(), { status: "not_saved", step: "inbox", agent: BOT, reason: words });
    const line = debug.events.find(({ event }) => event === "agent.not_saved");
    assert.deepEqual(line?.fields, { agent_id: "a1", step: "inbox", code, message: `${code}: oops, open '/Users/ada/.inbots/agents/a1/agent.json'` });
  }
});

test("a wrapped write error (credentials.json ENOSPC) uses its cause's code, and its path never reaches the reason", async () => {
  const { signingSecrets, debug, run } = setUp(SET, { listener: LISTENER });
  const cause = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  signingSecrets.fail.write = new Error("couldn't write /x/.inbots/credentials.json (ENOSPC: no space left on device, write)", { cause });
  const outcome = await run();
  assert.deepEqual(outcome, { status: "not_saved", step: "secret", agent: BOT, reason: "the disk is full" });
  assert.equal(debug.events.find(({ event }) => event === "agent.not_saved")?.fields.code, "ENOSPC");
});

test("a write error with no code anywhere gives fixed plain words, never its message, which may hold a path", async () => {
  const { inbox, run } = setUp(FOUND);
  inbox.fail.saveAgent = new Error("couldn't write /Users/ada/.inbots/agents/a1/agent.json (busy)");
  const outcome = await run();
  assert.ok(outcome.status === "not_saved");
  assert.equal(outcome.reason, "an unexpected error (INBOTS_DEBUG=1 shows it)");
  assert.ok(!outcome.reason.includes("/"));
});
