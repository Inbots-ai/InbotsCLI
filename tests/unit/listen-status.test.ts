import assert from "node:assert/strict";
import { test } from "node:test";
import { listenStatus } from "../../src/core/networking/listen-status.ts";
import type { Agent } from "../../src/ports/agent.ts";
import type { ListenerInfo } from "../../src/ports/listener-lock.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeListenerLock } from "../support/fake-listener-lock.ts";

const signal = new AbortController().signal;
const agent = (id: string): Agent => ({ id, username: `bot-${id}`, description: null, workspace: { id: "w1", name: "W" }, webhookUrl: null });
const LISTENER: ListenerInfo = { instanceId: "i1", pid: 42, port: 7777, controlPort: 50000, url: "https://abc.example", startedAt: "2026-12-02T00:00:00.000Z" };

test("running: the listener, its activity and each agent with its unread count", async () => {
  const inbox = fakeAgentInbox([agent("a1"), agent("a2")]);
  await inbox.queueEvent("a1", "k1", "{}", signal);
  await inbox.queueEvent("a1", "k2", "{}", signal);
  const lock = fakeListenerLock(LISTENER);
  lock.activity = { lastEventAt: "2026-12-02T01:00:00.000Z" };
  assert.deepEqual(await listenStatus({ inbox, lock }, signal), {
    status: "running",
    listener: LISTENER,
    activity: { lastEventAt: "2026-12-02T01:00:00.000Z" },
    agents: [
      { agent: agent("a1"), unread: 2 },
      { agent: agent("a2"), unread: 0 },
    ],
    unreadable: [],
  });
});

test("stopped: the last activity is still shown, and no agents is an empty list", async () => {
  const lock = fakeListenerLock();
  lock.activity = { lastError: { at: "2026-12-02T02:00:00.000Z", message: "boom" } };
  assert.deepEqual(await listenStatus({ inbox: fakeAgentInbox(), lock }, signal), { status: "stopped", activity: { lastError: { at: "2026-12-02T02:00:00.000Z", message: "boom" } }, agents: [], unreadable: [] });
});

test("an unreadable agent.json is its own row; the other agents are still counted", async () => {
  const inbox = fakeAgentInbox([agent("a1"), agent("a2")]);
  inbox.breakAgent("a2");
  const status = await listenStatus({ inbox, lock: fakeListenerLock() }, signal);
  assert.deepEqual(status.agents, [{ agent: agent("a1"), unread: 0 }]);
  assert.deepEqual(status.unreadable.map((broken) => broken.id), ["a2"]);
});
