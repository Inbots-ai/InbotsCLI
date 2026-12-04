import assert from "node:assert/strict";
import { test } from "node:test";
import { listen, type ListenServers, type ListenRequest, type WebhookChange } from "../../src/core/networking/listen.ts";
import type { ReceivedEvent, ReceiveResult } from "../../src/core/networking/receive-event.ts";
import { signingSecretName } from "../../src/core/signing-secret-name.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../src/core/stored-cli-sign-in.ts";
import type { Agent } from "../../src/ports/agent.ts";
import type { WebhookClear, WebhookSet } from "../../src/ports/inbots-api.ts";
import type { ListenerInfo } from "../../src/ports/listener-lock.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../support/fake-inbots-api.ts";
import { fakeListenerLock } from "../support/fake-listener-lock.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret_token";
const SECRET_1 = "whsec_one_0123456789";
const SECRET_2 = "whsec_two_0123456789";
const URL = "https://abc.example";
const agent = (id: string): Agent => ({ id, username: `bot-${id}`, description: null, workspace: { id: "w1", name: "W" }, webhookUrl: null });
const set = (secret: string): ScriptedAnswer<WebhookSet> => ({ ok: true, data: { status: "set", secret } });
const cleared: ScriptedAnswer<WebhookClear> = { ok: true, data: { status: "cleared" } };
const idOf = (change: WebhookChange) => ("agent" in change ? change.agent.id : change.unreadable.id);

type Script = { setWebhook?: ScriptedAnswer<WebhookSet>[]; clearWebhook?: ScriptedAnswer<WebhookClear>[] };

function setUp(agents: Agent[], script: Script, options: { holder?: ListenerInfo; signedIn?: boolean; hookPortInUse?: boolean } = {}) {
  const inbox = fakeAgentInbox(agents);
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(options.signedIn === false ? {} : { [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "ada", email: "ada@example.com" } }) });
  const signingSecrets = fakeSecretStore();
  const lock = fakeListenerLock(options.holder);
  const debug = fakeDebugLog();
  const order: string[] = [];
  let onStop: (() => void) | undefined;
  let onEvent: ((event: ReceivedEvent) => Promise<ReceiveResult>) | undefined;
  const servers: ListenServers = {
    async startControlServer(control) {
      order.push("control up");
      onStop = control.onStop;
      return { port: 50000, close: async () => void order.push("control down") };
    },
    async startHookServer(port, handler) {
      order.push(`hooks up ${port}`);
      if (options.hookPortInUse) return { ok: false, type: "port_in_use" };
      onEvent = handler;
      return { ok: true, close: async () => void order.push("hooks down") };
    },
  };
  const controller = new AbortController();
  const run = async (request: Partial<ListenRequest> = {}) => {
    try {
      return await listen(
        { api, secrets, signingSecrets, inbox, lock, debug: debug.log },
        { url: URL, port: 7777, force: false, servers, ...request },
        controller.signal,
      );
    } finally {
      debug.assertNoSecrets([TOKEN, SECRET_1, SECRET_2, ...(lock.stopToken ? [lock.stopToken] : [])]);
    }
  };
  return { inbox, api, signingSecrets, lock, debug, order, controller, run, stop: () => onStop?.(), event: (e: ReceivedEvent) => onEvent!(e) };
}

test("start: control server, claim with its port, hook server, webhooks on with each secret saved; stop: off, servers down, lock released", async () => {
  const t = setUp([agent("a1"), agent("a2")], { setWebhook: [set(SECRET_1), set(SECRET_2)], clearWebhook: [cleared, cleared] });
  const result = run(t, (started) => {
    assert.equal(started.listener.controlPort, 50000);
    assert.deepEqual(started.webhooks.map((w) => w.result), ["on", "on"]);
    assert.equal(t.lock.holder?.instanceId, started.listener.instanceId);
    assert.ok(t.lock.stopToken && t.lock.stopToken.length >= 64, "claimed with a stop token");
    t.stop();
  });
  const done = await result;
  assert.deepEqual({ ...done, webhooks: done.ok ? done.webhooks.map((w) => [idOf(w), w.result]) : [] }, {
    ok: true,
    status: "stopped",
    by: "stop_request",
    webhooks: [["a1", "off"], ["a2", "off"]],
  });
  assert.deepEqual(t.order, ["control up", "hooks up 7777", "hooks down", "control down"]);
  assert.equal(t.signingSecrets.secrets.get(signingSecretName("a1")), SECRET_1);
  assert.equal(t.signingSecrets.secrets.get(signingSecretName("a2")), SECRET_2);
  assert.deepEqual(t.api.calls, [
    { method: "setWebhook", argument: `a1 ${URL}/hooks/a1` },
    { method: "setWebhook", argument: `a2 ${URL}/hooks/a2` },
    { method: "clearWebhook", argument: `a1 ${URL}/hooks/a1` },
    { method: "clearWebhook", argument: `a2 ${URL}/hooks/a2` },
  ]);
  assert.equal(t.lock.holder, undefined, "lock released");
  assert.ok(t.lock.calls.indexOf("claim") < t.lock.calls.indexOf("release"));
});

test("one refused, missing or failing agent is recorded and skipped; the others still go on", async () => {
  const t = setUp([agent("a1"), agent("a2"), agent("a3"), agent("a4")], {
    setWebhook: [
      { ok: true, data: { status: "refused", message: "This agent is archived." } },
      { ok: true, data: { status: "not_found" } },
      { ok: false, failure: { type: "unavailable", reason: "couldn't reach inbots.co" } },
      set(SECRET_1),
    ],
    clearWebhook: [cleared, cleared, cleared, cleared],
  });
  await run(t, (started) => {
    assert.deepEqual(started.webhooks.map((w) => [idOf(w), w.result, w.reason]), [
      ["a1", "failed", "This agent is archived."],
      ["a2", "failed", "the agent is no longer on Inbots"],
      ["a3", "failed", "couldn't reach inbots.co"],
      ["a4", "on", undefined],
    ]);
    t.stop();
  });
  assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook on for bot-a1, bot-a2, bot-a3");
  assert.equal(t.signingSecrets.secrets.size, 1, "only a4's secret is saved");
});

test("a secret that can't be saved fails that agent loudly in plain words; the path and reason go to debug; the listener keeps running", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  t.signingSecrets.fail.write = new Error("Can't write ~/.inbots/credentials.json (disk full).");
  await run(t, (started) => {
    assert.deepEqual(started.webhooks.map((w) => [w.result, w.reason]), [["failed", "couldn't save its secret on this machine"]]);
    t.stop();
  });
  assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook on for bot-a1");
  assert.deepEqual(t.debug.events.find((e) => e.event === "listen.webhook_failed")?.fields, { agent_id: "a1", turning: "on", reason: "Can't write ~/.inbots/credentials.json (disk full)." });
});

test("the webhook deadline firing (AbortError) at start or stop says it took too long, never an unexpected error", async () => {
  const deadline = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "AbortError" });
  const t = setUp([agent("a1"), agent("a2")], {
    setWebhook: [set(SECRET_1), set(SECRET_2)],
    clearWebhook: [
      () => {
        throw deadline();
      },
      cleared,
    ],
  });
  t.signingSecrets.fail.write = deadline();
  const done = await run(t, (started) => {
    assert.deepEqual(started.webhooks.map((w) => [idOf(w), w.result, w.reason]), [
      ["a1", "failed", "it took too long"],
      ["a2", "failed", "it took too long"],
    ]);
    t.stop();
  });
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result, w.reason]), [["a1", "failed", "it took too long"], ["a2", "off", undefined]]);
});

test("at stop, a webhook another machine took over (pointed_elsewhere) or a gone agent is skipped silently", async () => {
  const t = setUp([agent("a1"), agent("a2")], {
    setWebhook: [set(SECRET_1), set(SECRET_2)],
    clearWebhook: [{ ok: true, data: { status: "pointed_elsewhere" } }, { ok: true, data: { status: "not_found" } }],
  });
  const done = await run(t, () => t.stop());
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => w.result), ["skipped", "skipped"]);
  assert.equal(t.lock.activity.lastError, undefined, "nothing to report");
});

test("an agent set up while listening is turned off at stop too", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared, cleared] });
  const done = await run(t, async () => {
    await t.inbox.saveAgent(agent("a2"), new AbortController().signal);
    t.stop();
  });
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result]), [["a1", "off"], ["a2", "off"]]);
});

test("Ctrl-C stops it: webhooks still turned off with their own deadline, lock released", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  const done = await run(t, () => t.controller.abort());
  assert.deepEqual(done.ok && [done.by, done.webhooks.map((w) => w.result)], ["signal", ["off"]]);
  assert.equal(t.lock.holder, undefined);
});

test("events reaching the hook server are checked and queued while it runs", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  await run(t, async () => {
    const { createHmac } = await import("node:crypto");
    const body = '{"event":"message.created"}';
    const signature = `sha256=${createHmac("sha256", SECRET_1).update(body).digest("hex")}`;
    assert.deepEqual(await t.event({ agentId: "a1", body, signature }), { status: "accepted", agent: agent("a1") });
    t.stop();
  });
  assert.equal(t.inbox.queues.get("a1")?.length, 1);
});

test("onEvent gets each event's agent id and outcome after it's answered; a duplicate too", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  const seen: [string, string][] = [];
  await run(
    t,
    async () => {
      const { createHmac } = await import("node:crypto");
      const body = '{"event":"message.created"}';
      const signature = `sha256=${createHmac("sha256", SECRET_1).update(body).digest("hex")}`;
      await t.event({ agentId: "a1", body, signature });
      await t.event({ agentId: "a1", body, signature });
      await t.event({ agentId: "a1", body, signature: "sha256=00" });
      await t.event({ agentId: "a9", body, signature });
      t.stop();
    },
    { onEvent: (agentId, outcome) => void seen.push([agentId, outcome.status]) },
  );
  assert.deepEqual(seen, [
    ["a1", "accepted"],
    ["a1", "duplicate"],
    ["a1", "bad_signature"],
    ["a9", "unknown_agent"],
  ]);
});

test("a receiveEvent throw reaches onEvent as failed, and the hook still rejects so it answers 5xx", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  const seen: string[] = [];
  await run(
    t,
    async () => {
      t.signingSecrets.fail.read = new Error("disk gone");
      await assert.rejects(t.event({ agentId: "a1", body: "{}", signature: "sha256=00" }), /disk gone/);
      t.stop();
    },
    { onEvent: (_agentId, outcome) => void seen.push(outcome.status) },
  );
  assert.deepEqual(seen, ["failed"]);
});

test("an onEvent that throws never changes the hook's answer", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  await run(
    t,
    async () => {
      assert.deepEqual(await t.event({ agentId: "a9", body: "{}", signature: undefined }), { status: "unknown_agent" });
      t.stop();
    },
    {
      onEvent: () => {
        throw new Error("stderr closed");
      },
    },
  );
  assert.ok(t.debug.events.some((e) => e.event === "listen.on_event_failed"));
});

test("another listener holds the lock: already_running, the control server closes, no hook server, nothing on Inbots", async () => {
  const holder: ListenerInfo = { instanceId: "old", pid: 1, port: 7777, controlPort: 40000, url: URL, startedAt: "2026-12-02T00:00:00.000Z" };
  const t = setUp([agent("a1")], {}, { holder });
  assert.deepEqual(await t.run(), { ok: false, failure: { type: "already_running", holder } });
  assert.deepEqual(t.order, ["control up", "control down"]);
  assert.deepEqual(t.api.calls, []);
  assert.equal(t.lock.holder, holder, "the other listener's lock is untouched");
});

test("--force stops the holder, then claims", async () => {
  const holder: ListenerInfo = { instanceId: "old", pid: 1, port: 7777, controlPort: 40000, url: URL, startedAt: "2026-12-02T00:00:00.000Z" };
  const t = setUp([], {}, { holder });
  const done = await run(t, () => t.stop(), { force: true });
  assert.equal(done.ok, true);
  assert.deepEqual(t.lock.calls.slice(0, 3), ["claim", "stopHolder", "claim"]);
});

test("the hook port in use: port_in_use, the lock released and nothing turned on", async () => {
  const t = setUp([agent("a1")], {}, { hookPortInUse: true });
  assert.deepEqual(await t.run(), { ok: false, failure: { type: "port_in_use", port: 7777 } });
  assert.deepEqual(t.order, ["control up", "hooks up 7777", "control down"]);
  assert.deepEqual(t.api.calls, []);
  assert.equal(t.lock.holder, undefined);
});

test("finishInterruptedWrites runs before the hook server starts, so no event races the tmp/ scan", async () => {
  const t = setUp([], {});
  const finish = t.inbox.finishInterruptedWrites;
  t.inbox.finishInterruptedWrites = async (s) => {
    t.order.push("finish writes");
    return finish(s);
  };
  await run(t, () => t.stop());
  assert.deepEqual(t.order.slice(0, 3), ["control up", "finish writes", "hooks up 7777"]);
});

test("claim throws: the control server is closed, nothing is released, and the error propagates", async () => {
  const t = setUp([agent("a1")], {});
  t.lock.fail.claim = new Error("Can't write ~/.inbots/listener.lock (disk full).");
  await assert.rejects(t.run(), { message: /disk full/ });
  assert.deepEqual(t.order, ["control up", "control down"]);
  assert.ok(!t.lock.calls.includes("release"));
});

test("--force's stopHolder rejects (Ctrl-C during the wait): the control server is closed", async () => {
  const holder: ListenerInfo = { instanceId: "old", pid: 1, port: 7777, controlPort: 40000, url: URL, startedAt: "2026-12-02T00:00:00.000Z" };
  const t = setUp([], {}, { holder });
  t.lock.stopAnswer = new DOMException("This operation was aborted", "AbortError"); // Ctrl-C mid-wait
  await assert.rejects(t.run({ force: true }), { name: "AbortError" });
  assert.deepEqual(t.order, ["control up", "control down"]);
  assert.equal(t.lock.holder, holder, "not ours, so not released");
});

test("Ctrl-C while webhooks are being turned on: those calls finish, every one is turned off again, lock released", async () => {
  const t = setUp([agent("a1"), agent("a2"), agent("a3")], {
    setWebhook: [
      () => {
        t.controller.abort(); // Ctrl-C while the calls are in flight; they have their own deadline and finish
        return { ok: true, data: { status: "set", secret: SECRET_1 } };
      },
      set(SECRET_2),
      set(SECRET_2),
    ],
    clearWebhook: [cleared, cleared, cleared],
  });
  const done = await t.run();
  assert.ok(done.ok);
  assert.equal(done.by, "signal");
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result]), [["a1", "off"], ["a2", "off"], ["a3", "off"]]);
  assert.equal(t.lock.holder, undefined);
  assert.deepEqual(t.order, ["control up", "hooks up 7777", "hooks down", "control down"]);
});

test("Ctrl-C before the agents are read: no webhook is turned on", async () => {
  const t = setUp([agent("a1")], { clearWebhook: [{ ok: true, data: { status: "pointed_elsewhere" } }] });
  const readAgents = t.inbox.readAgents;
  t.inbox.readAgents = async (s) => {
    const agents = await readAgents(s);
    t.controller.abort();
    return agents;
  };
  const done = await t.run();
  assert.deepEqual(t.api.calls.filter((c) => c.method === "setWebhook"), []);
  assert.ok(done.ok);
});

test("webhook calls run at once: a slow agent doesn't hold up the others, at start or at stop", async () => {
  // The first agent answers only once the second agent's call has been made: run one at a time, it fails.
  const afterTheOther = <T,>(method: "setWebhook" | "clearWebhook", answer: T) => async () => {
    for (let i = 0; i < 50 && t.api.calls.filter((c) => c.method === method).length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    if (t.api.calls.filter((c) => c.method === method).length < 2) {
      return { ok: false as const, failure: { type: "unavailable" as const, reason: "ran one agent at a time" } };
    }
    return { ok: true as const, data: answer };
  };
  const t = setUp([agent("a1"), agent("a2")], {
    setWebhook: [afterTheOther("setWebhook", { status: "set" as const, secret: SECRET_1 }), set(SECRET_2)],
    clearWebhook: [afterTheOther("clearWebhook", { status: "cleared" as const }), cleared],
  });
  const done = await run(t, (started) => {
    assert.deepEqual(started.webhooks.map((w) => [w.result, w.reason]), [["on", undefined], ["on", undefined]]);
    t.stop();
  });
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [w.result, w.reason]), [["off", undefined], ["off", undefined]]);
});

test("readAgents throws at start: rejects, both servers closed, lock released", async () => {
  const t = setUp([agent("a1")], {});
  t.inbox.fail.readAgents = new Error("~/.inbots/agents/a1/agent.json isn't valid JSON");
  await assert.rejects(t.run(), { message: /agent\.json/ });
  assert.deepEqual(t.order, ["control up", "hooks up 7777", "hooks down", "control down"]);
  assert.equal(t.lock.holder, undefined);
});

test("--force whose second claim still fails (another start won the race): already_running, control closed", async () => {
  const holder: ListenerInfo = { instanceId: "old", pid: 1, port: 7777, controlPort: 40000, url: URL, startedAt: "2026-12-02T00:00:00.000Z" };
  const racer: ListenerInfo = { ...holder, instanceId: "racer" };
  const t = setUp([], {}, { holder });
  const stopHolder = t.lock.stopHolder;
  t.lock.stopHolder = async (h, s) => {
    const result = await stopHolder(h, s);
    t.lock.holder = racer; // another start claimed between the stop and our claim
    return result;
  };
  assert.deepEqual(await t.run({ force: true }), { ok: false, failure: { type: "already_running", holder: racer } });
  assert.deepEqual(t.order, ["control up", "control down"]);
  assert.equal(t.lock.holder, racer, "the winner's lock is untouched");
});

test("a sign-in revoked before start: every agent fails with the reason, lastError lists them all", async () => {
  const revoked = { ok: false as const, failure: { type: "sign_in_invalid" as const, reason: "Your sign-in is no longer valid." } };
  const t = setUp([agent("a1"), agent("a2")], { setWebhook: [revoked, revoked], clearWebhook: [revoked, revoked] });
  await run(t, (started) => {
    assert.deepEqual(started.webhooks.map((w) => [idOf(w), w.result, w.reason]), [
      ["a1", "failed", "Your sign-in is no longer valid."],
      ["a2", "failed", "Your sign-in is no longer valid."],
    ]);
    assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook on for bot-a1, bot-a2");
    t.stop();
  });
  assert.equal(t.signingSecrets.secrets.size, 0);
});

test("an unreadable agent.json at start: that agent is failed at start and stop in plain words; the others go on", async () => {
  const t = setUp([agent("a1"), agent("a2")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  t.inbox.breakAgent("a2");
  const done = await run(t, (started) => {
    assert.deepEqual(started.webhooks.map((w) => [idOf(w), w.result]), [["a2", "failed"], ["a1", "on"]]);
    assert.equal(started.webhooks[0]?.reason, "its settings on this machine are damaged");
    assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook on for an agent whose settings are damaged");
    t.stop();
  });
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result]), [["a2", "failed"], ["a1", "off"]]);
  assert.equal(done.webhooks[0]?.reason, "its settings on this machine are damaged");
  assert.deepEqual(t.api.calls.map((call) => call.argument), [`a1 ${URL}/hooks/a1`, `a1 ${URL}/hooks/a1`], "nothing is called for a2");
  assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook off for an agent whose settings are damaged");
});

test("lastError names the readable agents and counts the damaged ones once", async () => {
  const t = setUp([agent("a1"), agent("a2"), agent("a3")], { setWebhook: [{ ok: true, data: { status: "refused", message: "This agent is archived." } }], clearWebhook: [cleared] });
  t.inbox.breakAgent("a2");
  t.inbox.breakAgent("a3");
  await run(t, () => {
    assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook on for bot-a1 and 2 agents whose settings are damaged");
    t.stop();
  });
});

test("an agent.json broken while running is still turned off at stop, from the copy read at start", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  const done = await run(t, () => {
    t.inbox.breakAgent("a1");
    t.stop();
  });
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result]), [["a1", "off"]]);
});

test("readAgents throws at stop: the agents read at start are turned off, reload_failed is recorded, the lock released", async () => {
  const t = setUp([agent("a1"), agent("a2")], { setWebhook: [set(SECRET_1), set(SECRET_2)], clearWebhook: [cleared, cleared] });
  const done = await run(t, () => {
    t.inbox.fail.readAgents = new Error("Can't read ~/.inbots/agents (disk gone).");
    t.stop();
  });
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result]), [["a1", "off"], ["a2", "off"]]);
  assert.deepEqual(t.debug.events.find((e) => e.event === "listen.reload_failed")?.fields, { reason: "Can't read ~/.inbots/agents (disk gone)." });
  assert.equal(t.lock.holder, undefined);
});

test("clearWebhook throws for one agent at stop: that agent is failed in plain words, the reason goes to debug, the others are still turned off", async () => {
  const t = setUp([agent("a1"), agent("a2")], {
    setWebhook: [set(SECRET_1), set(SECRET_2)],
    clearWebhook: [
      () => {
        throw new Error("socket hang up");
      },
      cleared,
    ],
  });
  const done = await run(t, () => t.stop());
  assert.ok(done.ok);
  assert.deepEqual(done.webhooks.map((w) => [idOf(w), w.result, w.reason]), [["a1", "failed", "an unexpected error (INBOTS_DEBUG=1 shows it)"], ["a2", "off", undefined]]);
  assert.equal(t.lock.activity.lastError?.message, "Couldn't turn the webhook off for bot-a1");
  assert.deepEqual(t.debug.events.find((e) => e.event === "listen.webhook_failed")?.fields, { agent_id: "a1", turning: "off", reason: "socket hang up" });
  assert.equal(t.lock.holder, undefined);
});

test("not signed in: nothing starts", async () => {
  const t = setUp([agent("a1")], {}, { signedIn: false });
  assert.deepEqual(await t.run(), { ok: false, failure: { type: "not_signed_in" } });
  assert.deepEqual(t.order, []);
  assert.deepEqual(t.lock.calls, []);
});

test("clean-up runs at start: stuck events are requeued", async () => {
  const t = setUp([agent("a1")], { setWebhook: [set(SECRET_1)], clearWebhook: [cleared] });
  await run(t, () => {
    assert.ok(t.inbox.calls.some((c) => c.method === "requeueStuckEvents"));
    assert.ok(t.inbox.calls.some((c) => c.method === "deleteOldSeen"));
    t.stop();
  });
});

// Runs listen and calls whileRunning once it has started (after onStarted and the first clean-up).
async function run(t: ReturnType<typeof setUp>, whileRunning: (started: Parameters<NonNullable<ListenRequest["onStarted"]>>[0]) => void | Promise<void>, request: Partial<ListenRequest> = {}) {
  return t.run({
    ...request,
    onStarted: (started) => void setImmediate(() => void whileRunning(started)),
  });
}
