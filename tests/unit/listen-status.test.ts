import assert from "node:assert/strict";
import { test } from "node:test";
import { listenStatus } from "../../src/core/networking/listen-status.ts";
import type { Agent } from "../../src/ports/agent.ts";
import type { ListenerInfo } from "../../src/ports/listener-lock.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeListenerLock } from "../support/fake-listener-lock.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";
import { signingSecretName } from "../../src/core/signing-secret-name.ts";

const signal = new AbortController().signal;
const agent = (id: string): Agent => ({ id, username: `bot-${id}`, description: null, workspace: { id: "w1", name: "W" }, webhookUrl: null });
const secretsFor = (...ids: string[]) => fakeSecretStore(Object.fromEntries(ids.map((id) => [signingSecretName(id), "whsec_x"])));
const NO_DEBUG = fakeDebugLog().log;
const LISTENER: ListenerInfo = { instanceId: "i1", pid: 42, port: 7777, controlPort: 50000, url: "https://abc.example", startedAt: "2026-12-02T00:00:00.000Z" };

test("running: the listener, its activity and each agent with its unread count", async () => {
  const inbox = fakeAgentInbox([agent("a1"), agent("a2")]);
  await inbox.queueEvent("a1", "k1", "{}", signal);
  await inbox.queueEvent("a1", "k2", "{}", signal);
  const lock = fakeListenerLock(LISTENER);
  lock.activity = { lastEventAt: "2026-12-02T01:00:00.000Z" };
  assert.deepEqual(await listenStatus({ inbox, lock, signingSecrets: secretsFor("a1", "a2"), debug: NO_DEBUG }, signal), {
    status: "running",
    listener: LISTENER,
    activity: { lastEventAt: "2026-12-02T01:00:00.000Z" },
    agents: [
      { agent: agent("a1"), unread: 2, damaged: false },
      { agent: agent("a2"), unread: 0, damaged: false },
    ],
    unreadable: [],
  });
});

test("stopped: the last activity is still shown, and no agents is an empty list", async () => {
  const lock = fakeListenerLock();
  lock.activity = { lastError: { at: "2026-12-02T02:00:00.000Z", message: "boom" } };
  assert.deepEqual(await listenStatus({ inbox: fakeAgentInbox(), lock, signingSecrets: secretsFor(), debug: NO_DEBUG }, signal), { status: "stopped", activity: { lastError: { at: "2026-12-02T02:00:00.000Z", message: "boom" } }, agents: [], unreadable: [] });
});

test("an unreadable agent.json is its own row; the other agents are still counted", async () => {
  const inbox = fakeAgentInbox([agent("a1"), agent("a2")]);
  inbox.breakAgent("a2");
  const status = await listenStatus({ inbox, lock: fakeListenerLock(), signingSecrets: secretsFor(), debug: NO_DEBUG }, signal);
  assert.deepEqual(status.agents, [{ agent: agent("a1"), unread: 0, damaged: false }]);
  assert.deepEqual(status.unreadable.map((broken) => broken.id), ["a2"]);
});

test("while running, an agent whose signing secret is missing is damaged; one with its secret isn't", async () => {
  const inbox = fakeAgentInbox([agent("a1"), agent("a2")]);
  const status = await listenStatus({ inbox, lock: fakeListenerLock(LISTENER), signingSecrets: secretsFor("a1"), debug: NO_DEBUG }, signal);
  assert.deepEqual(
    status.agents.map((row) => [row.agent.id, row.damaged]),
    [
      ["a1", false],
      ["a2", true],
    ],
  );
});

test("while stopped, a missing secret is normal (setup saves one only while a listener runs): never damaged, and no secret is read", async () => {
  const inbox = fakeAgentInbox([agent("a1")]);
  const signingSecrets = secretsFor();
  const status = await listenStatus({ inbox, lock: fakeListenerLock(), signingSecrets, debug: NO_DEBUG }, signal);
  assert.deepEqual(status.agents, [{ agent: agent("a1"), unread: 0, damaged: false }]);
  assert.deepEqual(signingSecrets.calls, []);
});

test("while running, an unreadable credentials.json marks the agent damaged instead of failing status; the reason goes to debug", async () => {
  const inbox = fakeAgentInbox([agent("a1")]);
  const signingSecrets = secretsFor("a1");
  signingSecrets.fail.read = new Error("couldn't read /home/u/.inbots/credentials.json (EACCES)");
  const debug = fakeDebugLog();
  const status = await listenStatus({ inbox, lock: fakeListenerLock(LISTENER), signingSecrets, debug: debug.log }, signal);
  assert.deepEqual(status.agents, [{ agent: agent("a1"), unread: 0, damaged: true }]);
  assert.deepEqual(debug.events.find((e) => e.event === "listen.status_secret_failed")?.fields, { agent_id: "a1", reason: "couldn't read /home/u/.inbots/credentials.json (EACCES)" });
});
