import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { receiveEvent } from "../../src/core/networking/receive-event.ts";
import { signingSecretName } from "../../src/core/signing-secret-name.ts";
import type { Agent } from "../../src/ports/agent.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeListenerLock } from "../support/fake-listener-lock.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const SECRET = "whsec_0123456789abcdef";
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: { id: "w1", name: "Research" }, webhookUrl: null };
const BODY = JSON.stringify({ event: "message.created", data: { deliveryId: "d1" } });
const sign = (body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const signal = new AbortController().signal;

function setUp(secrets: Record<string, string> = { [signingSecretName("a1")]: SECRET }) {
  const inbox = fakeAgentInbox([BOT]);
  const signingSecrets = fakeSecretStore(secrets);
  const lock = fakeListenerLock();
  const debug = fakeDebugLog();
  const receive = async (event: { agentId?: string; body?: string; signature?: string | undefined }) => {
    try {
      const body = event.body ?? BODY;
      const signature = "signature" in event ? event.signature : sign(body);
      return await receiveEvent({ inbox, signingSecrets, lock, debug: debug.log }, { agentId: event.agentId ?? "a1", body, signature }, signal);
    } finally {
      debug.assertNoSecrets([SECRET]);
    }
  };
  return { inbox, signingSecrets, lock, debug, receive };
}

test("a correctly signed event is queued once, recorded as the last event, and a retry is a duplicate", async () => {
  const { inbox, lock, receive } = setUp();
  assert.deepEqual(await receive({}), { status: "accepted", agent: BOT });
  assert.equal(inbox.queues.get("a1")?.length, 1);
  assert.ok(lock.activity.lastEventAt, "lastEventAt recorded");
  assert.deepEqual(await receive({}), { status: "duplicate", agent: BOT });
  assert.equal(inbox.queues.get("a1")?.length, 1, "the retry isn't queued again");
});

test("an unknown agent is refused before any secret is read", async () => {
  const { signingSecrets, inbox, receive } = setUp();
  assert.deepEqual(await receive({ agentId: "a9" }), { status: "unknown_agent" });
  assert.deepEqual(signingSecrets.calls, []);
  assert.equal(inbox.queues.get("a1")?.length, 0);
});

test("a missing secret is refused before the signature is checked, and lastError says in plain words that its settings are damaged", async () => {
  const { inbox, lock, receive } = setUp({});
  assert.deepEqual(await receive({ signature: "sha256=00" }), { status: "secret_missing", agent: BOT });
  assert.equal(lock.activity.lastError?.message, "research-bot's settings on this machine are damaged");
  assert.ok(!Number.isNaN(Date.parse(lock.activity.lastError?.at ?? "")), "the error carries when it happened");
  assert.equal(inbox.queues.get("a1")?.length, 0);
});

test("a wrong, missing, malformed or other-secret signature is refused and nothing is queued", async () => {
  for (const signature of [undefined, "", "sha256=", "sha256=zz", sign(BODY).slice(0, -2), sign(BODY, "other"), sign(BODY).replace("sha256=", "sha1=")]) {
    const { inbox, lock, receive } = setUp();
    assert.deepEqual(await receive({ signature }), { status: "bad_signature", agent: BOT }, String(signature));
    assert.equal(inbox.queues.get("a1")?.length, 0, String(signature));
    assert.equal(lock.activity.lastError?.message, "An event for research-bot didn't come from Inbots (wrong signature)");
  }
});

test("the signature covers the exact body: one changed byte is refused", async () => {
  const { receive } = setUp();
  assert.deepEqual(await receive({ body: `${BODY} `, signature: sign(BODY) }), { status: "bad_signature", agent: BOT });
});

test("the secret is read on every event, so a secret re-written by setup counts at once", async () => {
  const { signingSecrets, receive } = setUp();
  await receive({});
  signingSecrets.secrets.set(signingSecretName("a1"), "whsec_new");
  const body = JSON.stringify({ event: "message.created", data: { deliveryId: "d2" } });
  assert.deepEqual(await receive({ body, signature: sign(body, "whsec_new") }), { status: "accepted", agent: BOT });
  assert.equal(signingSecrets.calls.filter((call) => call.method === "read").length, 2);
});

test("an agent removed between the two reads is unknown_agent", async () => {
  const { inbox, receive } = setUp();
  const queueEvent = inbox.queueEvent;
  inbox.queueEvent = async (...args) => {
    inbox.agents.delete("a1");
    inbox.queues.delete("a1");
    return queueEvent(...args);
  };
  assert.deepEqual(await receive({}), { status: "unknown_agent" });
});

test("failing to record activity never refuses an event that is already queued", async () => {
  const { inbox, lock, debug, receive } = setUp();
  lock.fail.recordActivity = new Error("disk full");
  assert.deepEqual(await receive({}), { status: "accepted", agent: BOT });
  assert.equal(inbox.queues.get("a1")?.length, 1);
  assert.ok(debug.events.some((e) => e.event === "listen.activity_failed"));
});

test("a damaged agent.json is agent_unreadable (answered 5xx), not a throw; lastError is plain words and the reason goes to debug", async () => {
  const { inbox, lock, debug, receive } = setUp();
  inbox.breakAgent("a1", "Unexpected end of JSON input");
  assert.deepEqual(await receive({}), { status: "agent_unreadable" });
  assert.equal(lock.activity.lastError?.message, "An agent's settings on this machine are damaged");
  assert.ok(debug.events.some((e) => e.event === "listen.event_failed" && e.fields.agent_id === "a1" && String(e.fields.reason).includes("Unexpected end of JSON input")));
  assert.equal(inbox.queues.get("a1")?.length, 0);
});

test("Ctrl-C while reading the agent rejects with AbortError, never agent_unreadable", async () => {
  const { inbox, receive } = setUp();
  inbox.fail.readAgent = Object.assign(new Error("aborted"), { name: "AbortError" });
  await assert.rejects(receive({}), { name: "AbortError" });
});

test("any other throw rejects (the hook server answers 5xx, Inbots retries); lastError names the agent in plain words, the reason goes to debug", async () => {
  const { inbox, lock, debug, receive } = setUp();
  inbox.fail.queueEvent = new Error("ENOSPC: no space left on device, open '/home/u/.inbots/agents/a1/tmp/x'");
  await assert.rejects(receive({}), /ENOSPC/);
  assert.equal(lock.activity.lastError?.message, "Couldn't take an event for research-bot on this machine; Inbots will retry");
  assert.ok(debug.events.some((e) => e.event === "listen.event_failed" && String(e.fields.reason).includes("ENOSPC")));

  const other = setUp();
  other.signingSecrets.fail.read = new Error("Can't read ~/.inbots/credentials.json.");
  await assert.rejects(other.receive({}));
  assert.equal(other.lock.activity.lastError?.message, "Couldn't take an event for research-bot on this machine; Inbots will retry");
});
