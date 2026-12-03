import assert from "node:assert/strict";
import { test } from "node:test";
import { dequeueAgentEvents, type DequeueAgentEventsRequest } from "../../src/core/harness/dequeue-agent-events.ts";
import type { Agent } from "../../src/ports/agent.ts";
import type { DeliveryMark } from "../../src/ports/inbots-api.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../support/fake-inbots-api.ts";

const AGENT_KEY = "inb_agent_0123456789abcdef";
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: { id: "w1", name: "Research" }, webhookUrl: null };
const message = (deliveryId: string) => JSON.stringify({ event: "message.created", data: { deliveryId, messageId: `m-${deliveryId}`, threadId: "t1" } });
const TASK_EVENT = JSON.stringify({ event: "task.created", data: { taskEventDeliveryId: "ted1", taskId: "k1" } });

async function setUp(bodies: string[], marks: ScriptedAnswer<DeliveryMark>[] = []) {
  const inbox = fakeAgentInbox([BOT]);
  const signal = new AbortController().signal;
  for (const [i, body] of bodies.entries()) await inbox.queueEvent("a1", `key${i}`, body, signal);
  inbox.calls.length = 0;
  const api = fakeInbotsApi({ markDelivered: marks });
  const debug = fakeDebugLog();
  const order: string[] = [];
  const shown: string[] = [];
  const run = async (request: Partial<DequeueAgentEventsRequest> = {}) => {
    try {
      return await dequeueAgentEvents(
        { inbox, api, debug: debug.log },
        { agentId: "a1", agentKey: AGENT_KEY, ...request },
        async (line) => {
          order.push(`show ${line}`);
          shown.push(line);
        },
        signal,
      );
    } finally {
      debug.assertNoSecrets([AGENT_KEY]);
    }
  };
  const originalMark = api.markDelivered;
  api.markDelivered = (key, deliveryId, s) => {
    order.push(`mark ${deliveryId}`);
    return originalMark(key, deliveryId, s);
  };
  return { inbox, api, order, shown, run };
}

const marked: ScriptedAnswer<DeliveryMark> = { ok: true, data: { status: "marked" } };

test("each event is shown before it is marked delivered, oldest first, then deleted", async () => {
  const { inbox, order, run } = await setUp([message("d1"), message("d2")], [marked, marked]);
  assert.deepEqual(await run(), { status: "done", shown: 2, notMarked: [] });
  assert.deepEqual(order, [`show ${message("d1")}`, "mark d1", `show ${message("d2")}`, "mark d2"]);
  assert.equal(inbox.taken.size, 0, "nothing left in taken");
  assert.equal(inbox.queues.get("a1")?.length, 0);
});

test("an empty queue shows nothing and calls nothing", async () => {
  const { api, run } = await setUp([]);
  assert.deepEqual(await run(), { status: "done", shown: 0, notMarked: [] });
  assert.equal(api.calls.length, 0);
});

test("a task event is shown and deleted but never marked: it has no message delivery", async () => {
  const { api, shown, run } = await setUp([TASK_EVENT]);
  assert.deepEqual(await run(), { status: "done", shown: 1, notMarked: [] });
  assert.deepEqual(shown, [TASK_EVENT]);
  assert.equal(api.calls.length, 0);
});

test("a rejected agent key stops marking for the rest of the run, but every event is still shown", async () => {
  const { api, shown, run } = await setUp([message("d1"), message("d2"), message("d3")], [{ ok: true, data: { status: "key_rejected" } }]);
  assert.deepEqual(await run(), {
    status: "done",
    shown: 3,
    notMarked: [
      { deliveryId: "d1", reason: "key_rejected" },
      { deliveryId: "d2", reason: "key_rejected" },
      { deliveryId: "d3", reason: "key_rejected" },
    ],
  });
  assert.equal(api.calls.length, 1, "one call, not one per event");
  assert.equal(shown.length, 3);
});

test("with no INBOTS_AGENT_KEY, events are shown and each message is reported not marked", async () => {
  const { api, run } = await setUp([message("d1")]);
  assert.deepEqual(await run({ agentKey: undefined }), { status: "done", shown: 1, notMarked: [{ deliveryId: "d1", reason: "no_agent_key" }] });
  assert.equal(api.calls.length, 0);
});

test("a failed or unknown delivery is reported with its reason, and the event is still deleted", async () => {
  const { inbox, run } = await setUp(
    [message("d1"), message("d2")],
    [{ ok: false, failure: { type: "unavailable", reason: "couldn't reach inbots.co" } }, { ok: true, data: { status: "not_found" } }],
  );
  assert.deepEqual(await run(), {
    status: "done",
    shown: 2,
    notMarked: [
      { deliveryId: "d1", reason: "failed", detail: "couldn't reach inbots.co" },
      { deliveryId: "d2", reason: "not_found" },
    ],
  });
  assert.equal(inbox.taken.size, 0);
});

test("an agent not set up on this machine is not_set_up, and its queue is never touched", async () => {
  const { inbox, run } = await setUp([message("d1")]);
  assert.deepEqual(await run({ agentId: "a9" }), { status: "not_set_up" });
  assert.deepEqual(inbox.calls.map((call) => call.method), ["readAgent"]);
});

test("a body that isn't JSON is still shown, and never marked", async () => {
  const { api, shown, run } = await setUp(["not json"]);
  assert.deepEqual(await run(), { status: "done", shown: 1, notMarked: [] });
  assert.deepEqual(shown, ["not json"]);
  assert.equal(api.calls.length, 0);
});

test("a write that fails after a delay (EPIPE: the harness closed stdout) leaves the event unmarked and not deleted", async () => {
  const inbox = fakeAgentInbox([BOT]);
  const signal = new AbortController().signal;
  await inbox.queueEvent("a1", "k1", message("d1"), signal);
  const api = fakeInbotsApi({});
  const failsLater = () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error("write EPIPE")), 10));
  await assert.rejects(dequeueAgentEvents({ inbox, api, debug: () => {} }, { agentId: "a1", agentKey: AGENT_KEY }, failsLater, signal), {
    message: "write EPIPE",
  });
  assert.equal(api.calls.length, 0, "never marked delivered");
  assert.equal(inbox.taken.size, 1, "left in taken/, so requeueStuckEvents requeues it");
});

test("Ctrl-C while marking rejects with AbortError and leaves the shown event in taken, never deleted", async () => {
  const inbox = fakeAgentInbox([BOT]);
  const controller = new AbortController();
  await inbox.queueEvent("a1", "k1", message("d1"), controller.signal);
  const api = fakeInbotsApi({
    markDelivered: [
      () => {
        controller.abort();
        controller.signal.throwIfAborted();
        return { ok: true, data: { status: "marked" } };
      },
    ],
  });
  await assert.rejects(dequeueAgentEvents({ inbox, api, debug: () => {} }, { agentId: "a1", agentKey: AGENT_KEY }, async () => {}, controller.signal), {
    name: "AbortError",
  });
  assert.equal(inbox.taken.size, 1);
});

test("marking waits for the write to finish: a slow show is still shown before it is marked", async () => {
  const inbox = fakeAgentInbox([BOT]);
  const signal = new AbortController().signal;
  await inbox.queueEvent("a1", "k1", message("d1"), signal);
  const order: string[] = [];
  const api = fakeInbotsApi({ markDelivered: [marked] });
  const mark = api.markDelivered;
  api.markDelivered = (key, id, s) => (order.push("mark"), mark(key, id, s));
  const slowShow = () => new Promise<void>((resolve) => setTimeout(() => (order.push("flushed"), resolve()), 10));
  await dequeueAgentEvents({ inbox, api, debug: () => {} }, { agentId: "a1", agentKey: AGENT_KEY }, slowShow, signal);
  assert.deepEqual(order, ["flushed", "mark"]);
});

test("each event is shown as one line: pretty-printed JSON is compacted, and other line breaks are escaped", async () => {
  const pretty = JSON.stringify(JSON.parse(message("d1")), null, 2);
  const { shown, run } = await setUp([pretty, "line one\nline two"], [marked]);
  await run();
  assert.deepEqual(shown, [message("d1"), "line one\\nline two"]);
  assert.ok(shown.every((line) => !line.includes("\n")));
});

test("another agent's unreadable agent.json doesn't stop this agent's events", async () => {
  const { inbox, run } = await setUp([message("d1")], [marked]);
  inbox.fail.readAgents = new Error("couldn't read ~/.inbots/agents/a2/agent.json (not an agent)");
  assert.deepEqual(await run(), { status: "done", shown: 1, notMarked: [] });
});
