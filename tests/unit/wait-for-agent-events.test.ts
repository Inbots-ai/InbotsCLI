import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForAgentEvents, type WaitForAgentEventsRequest } from "../../src/core/harness/wait-for-agent-events.ts";
import type { Agent } from "../../src/ports/agent.ts";
import { fakeAgentInbox, type FakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";

const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: { id: "w1", name: "Research" }, webhookUrl: null };
const EVENT = JSON.stringify({ event: "task.created", data: { taskEventDeliveryId: "ted1", taskId: "k1" } });

type Options = {
  request?: Partial<WaitForAgentEventsRequest>;
  inbox?: FakeAgentInbox;
  /** Called before each sleep with its number (1-based): queue an event, kill the pid, abort. */
  onSleep?: (sleepNumber: number, inbox: FakeAgentInbox) => Promise<void> | void;
  alive?: (pid: number) => boolean;
  signal?: AbortSignal;
};

/** A fake clock: sleep advances now by exactly the ms asked, so a run takes no real time. */
async function run({ request = {}, inbox = fakeAgentInbox([BOT]), onSleep, alive = () => true, signal = new AbortController().signal }: Options = {}) {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const debug = fakeDebugLog();
  const outcome = await waitForAgentEvents(
    {
      inbox,
      sleep: async (ms, s) => {
        sleeps.push(ms);
        await onSleep?.(sleeps.length, inbox);
        s.throwIfAborted();
        now += ms;
      },
      now: () => now,
      isAlive: alive,
      debug: debug.log,
    },
    { agentId: "a1", seconds: 10, whilePid: undefined, ...request },
    signal,
  );
  return { outcome, sleeps, inbox, debug, taken: inbox.calls.filter((call) => call.method === "takeNextEvent").length };
}

const queue = (inbox: FakeAgentInbox, key = "k") => inbox.queueEvent("a1", key, EVENT, new AbortController().signal);

test("an event already queued: ready at once, no sleep", async () => {
  const inbox = fakeAgentInbox([BOT]);
  await queue(inbox);
  const { outcome, sleeps } = await run({ inbox });
  assert.deepEqual({ outcome, sleeps }, { outcome: { status: "ready" }, sleeps: [] });
});

test("an event after 3 polls: ready after 3 one-second sleeps, nothing taken", async () => {
  const { outcome, sleeps, taken, debug } = await run({ onSleep: (n, inbox) => (n === 3 ? queue(inbox).then(() => {}) : undefined) });
  assert.deepEqual({ outcome, sleeps, taken }, { outcome: { status: "ready" }, sleeps: [1000, 1000, 1000], taken: 0 });
  assert.deepEqual(debug.events.at(-1), { event: "events.wait_end", fields: { agent_id: "a1", status: "ready", polls: 4 } });
});

test("no event: deadline after exactly the seconds asked", async () => {
  const { outcome, sleeps } = await run({ request: { seconds: 3 } });
  assert.deepEqual(outcome, { status: "deadline" });
  assert.equal(sleeps.reduce((a, b) => a + b, 0), 3000);
});

test("the last sleep is cut to the deadline, not a whole poll past it", async () => {
  const { sleeps } = await run({ request: { seconds: 2.5 } });
  assert.deepEqual(sleeps, [1000, 1000, 500]);
});

test("the watched pid dies on poll 2: pid_gone, nothing taken", async () => {
  let dead = false;
  const { outcome, sleeps, taken } = await run({
    request: { whilePid: 4242 },
    alive: (pid) => pid === 4242 && !dead,
    onSleep: () => void (dead = true),
  });
  assert.deepEqual({ outcome, sleeps: sleeps.length, taken }, { outcome: { status: "pid_gone" }, sleeps: 1, taken: 0 });
});

test("an event and a dead pid in the same poll: ready, so the mail is still handed over", async () => {
  const inbox = fakeAgentInbox([BOT]);
  await queue(inbox);
  const { outcome } = await run({ inbox, request: { whilePid: 4242 }, alive: () => false });
  assert.deepEqual(outcome, { status: "ready" });
});

test("no whilePid: isAlive is never asked", async () => {
  const { outcome } = await run({ request: { seconds: 1 }, alive: () => assert.fail("isAlive called") });
  assert.deepEqual(outcome, { status: "deadline" });
});

test("not set up on this machine: ready at once, so dequeue reports it; no poll, no sleep", async () => {
  const inbox = fakeAgentInbox([]);
  const { outcome, sleeps } = await run({ inbox });
  assert.deepEqual({ outcome, sleeps }, { outcome: { status: "ready" }, sleeps: [] });
  assert.ok(!inbox.calls.some((call) => call.method === "countUnreadEvents"));
});

test("a damaged agent.json: ready at once, so dequeue reports it", async () => {
  const inbox = fakeAgentInbox([BOT]);
  inbox.breakAgent("a1");
  const { outcome, sleeps } = await run({ inbox });
  assert.deepEqual({ outcome, sleeps }, { outcome: { status: "ready" }, sleeps: [] });
});

test("an abort during a sleep rejects with AbortError", async () => {
  const controller = new AbortController();
  await assert.rejects(
    run({ signal: controller.signal, onSleep: (n) => void (n === 2 && controller.abort()) }),
    (error: Error) => error.name === "AbortError",
  );
});

test("an abort before the agent is read rejects with AbortError, not ready", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(run({ signal: controller.signal }), (error: Error) => error.name === "AbortError");
});
