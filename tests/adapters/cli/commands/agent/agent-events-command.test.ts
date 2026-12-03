import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createAgentEventsCommand } from "../../../../../src/adapters/driving/cli/commands/agent/agent-events-command.ts";
import type { DequeueAgentEventsPorts } from "../../../../../src/core/harness/dequeue-agent-events.ts";
import type { Agent } from "../../../../../src/ports/agent.ts";
import type { DeliveryMark } from "../../../../../src/ports/inbots-api.ts";
import { fakeAgentInbox, type FakeAgentInbox } from "../../../../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../../../../support/fake-inbots-api.ts";

const AGENT_KEY = "inb_agent_0123456789abcdef";
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: { id: "w1", name: "Research" }, webhookUrl: null };
const ARGS = ["--agent", "a1"];
const message = (deliveryId: string) => JSON.stringify({ event: "message.created", data: { deliveryId, messageId: `m-${deliveryId}`, threadId: "t1" } });
const marked: ScriptedAnswer<DeliveryMark> = { ok: true, data: { status: "marked" } };
const notFound: ScriptedAnswer<DeliveryMark> = { ok: true, data: { status: "not_found" } };
const keyRejected: ScriptedAnswer<DeliveryMark> = { ok: true, data: { status: "key_rejected" } };
const failed: ScriptedAnswer<DeliveryMark> = { ok: false, failure: { type: "unavailable", reason: "couldn't reach www.inbots.co" } };

type SetUp = {
  bodies?: string[];
  marks?: ScriptedAnswer<DeliveryMark>[];
  agentKey?: string | null; // null: INBOTS_AGENT_KEY isn't set
  setUp?: boolean;
  breakInbox?: (inbox: FakeAgentInbox) => void;
  show?: (line: string) => Promise<void>;
};

/** Runs the command once. Checks the agent key never reaches any output, and the ports getter has no secret store. */
async function run(args: string[], { bodies = [], marks = [], agentKey = AGENT_KEY, setUp = true, breakInbox, show }: SetUp = {}) {
  const inbox = fakeAgentInbox(setUp ? [BOT] : []);
  const signal = new AbortController().signal;
  for (const [i, body] of bodies.entries()) await inbox.queueEvent("a1", `key${i}`, body, signal);
  breakInbox?.(inbox);
  const api = fakeInbotsApi({ markDelivered: marks });
  const debug = fakeDebugLog();
  const out: string[] = [];
  const err: string[] = [];
  let portsAsked = 0;
  const ports = (): DequeueAgentEventsPorts => {
    portsAsked++;
    return { inbox, api, debug: debug.log };
  };
  const command = createAgentEventsCommand({
    ports,
    agentKey: () => agentKey ?? undefined,
    show: show ?? (async (line) => void out.push(`${line}\n`)),
  });
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const exitCode = await runCommand(command, args, io, signal);
  const stdout = out.join("");
  const stderr = err.join("");
  const asked = portsAsked;
  debug.assertNoSecrets([AGENT_KEY]);
  assert.ok(!stdout.includes(AGENT_KEY) && !stderr.includes(AGENT_KEY), "the agent key reached the output");
  return { exitCode, stdout, stderr, api, inbox, debug, portsAsked: asked, ports: ports() };
}

test("prints each event as one JSON line on stdout, oldest first; marks each message delivered with the agent key; exit 0", async () => {
  const { exitCode, stdout, stderr, api, inbox } = await run(ARGS, { bodies: [message("d1"), message("d2")], marks: [marked, marked] });
  assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: "" });
  assert.deepEqual(stdout.trimEnd().split("\n").map((line) => JSON.parse(line).data.deliveryId), ["d1", "d2"]);
  assert.deepEqual(api.calls.map(({ method, argument }) => `${method} ${argument}`), ["markDelivered d1", "markDelivered d2"]);
  assert.deepEqual(inbox.queues.get("a1"), []);
});

test("an empty queue prints nothing and exits 0", async () => {
  const { exitCode, stdout, stderr } = await run(ARGS);
  assert.deepEqual({ exitCode, stdout, stderr }, { exitCode: 0, stdout: "", stderr: "" });
});

test("its ports carry no secret store: the keychain and the CLI sign-in are out of reach (F-2)", async () => {
  const { ports } = await run(ARGS);
  assert.deepEqual(Object.keys(ports).sort(), ["api", "debug", "inbox"]);
});

test("INBOTS_AGENT_KEY not set: events still print; one warning with the count; exit 0", async () => {
  const { exitCode, stdout, stderr, api } = await run(ARGS, { bodies: [message("d1"), message("d2")], agentKey: null });
  assert.equal(exitCode, 0);
  assert.equal(stdout.trimEnd().split("\n").length, 2);
  assert.deepEqual(api.calls, []);
  assert.equal(stderr, "INBOTS_AGENT_KEY isn't set, so 2 messages for research-bot weren't marked delivered. The dashboard shows them as notified.\n");
});

test("INBOTS_AGENT_KEY not set, one message: the singular", async () => {
  const { stderr } = await run(ARGS, { bodies: [message("d1")], agentKey: "" });
  assert.equal(stderr, "INBOTS_AGENT_KEY isn't set, so 1 message for research-bot wasn't marked delivered. The dashboard shows it as notified.\n");
});

test("key_rejected: one warning with the count and the new-key command; exit 0", async () => {
  const { exitCode, stderr } = await run(ARGS, { bodies: [message("d1"), message("d2")], marks: [keyRejected] });
  assert.equal(exitCode, 0);
  assert.equal(
    stderr,
    "Inbots rejected research-bot's agent key, so 2 messages weren't marked delivered.\n\nTo make a new key, run:\n  inbots agent setup --agent a1 --new-key\n",
  );
});

test("not_found: singular and plural", async () => {
  const one = await run(ARGS, { bodies: [message("d1")], marks: [notFound] });
  assert.equal(one.stderr, "Inbots has no delivery for 1 message shown to research-bot, so it wasn't marked delivered.\n");
  const two = await run(ARGS, { bodies: [message("d1"), message("d2")], marks: [notFound, notFound] });
  assert.equal(two.stderr, "Inbots has no delivery for 2 messages shown to research-bot, so they weren't marked delivered.\n");
});

test("failed: the reason, singular and plural; exit 0", async () => {
  const one = await run(ARGS, { bodies: [message("d1")], marks: [failed] });
  assert.equal(one.exitCode, 0);
  assert.equal(one.stderr, "Couldn't mark 1 message for research-bot delivered (couldn't reach www.inbots.co). The dashboard shows it as notified.\n");
  const two = await run(ARGS, { bodies: [message("d1"), message("d2")], marks: [failed, failed] });
  assert.equal(two.stderr, "Couldn't mark 2 messages for research-bot delivered (couldn't reach www.inbots.co). The dashboard shows them as notified.\n");
});

test("several reasons in one run: one block each, a blank line apart", async () => {
  const { stderr } = await run(ARGS, { bodies: [message("d1"), message("d2"), message("d3")], marks: [notFound, failed, failed] });
  assert.equal(
    stderr,
    "Inbots has no delivery for 1 message shown to research-bot, so it wasn't marked delivered.\n\n" +
      "Couldn't mark 2 messages for research-bot delivered (couldn't reach www.inbots.co). The dashboard shows them as notified.\n",
  );
});

test("not_set_up: the setup command on stderr, nothing printed; exit 1", async () => {
  const { exitCode, stdout, stderr } = await run(ARGS, { setUp: false });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 1, stdout: "" });
  assert.equal(stderr, "This agent isn't set up on this machine.\n\nTo set it up, run:\n  inbots agent setup --agent a1\n");
});

test("damaged: the fix command on stderr, nothing taken; exit 1", async () => {
  const { exitCode, stdout, stderr, inbox } = await run(ARGS, { bodies: [message("d1")], breakInbox: (box) => box.breakAgent("a1") });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 1, stdout: "" });
  assert.equal(stderr, "This agent's settings on this machine are damaged.\n\nTo fix it, set it up again:\n  inbots agent setup --agent a1\n");
  assert.equal(inbox.queues.get("a1")?.length, 1);
});

test("the harness stops reading (show rejects with EPIPE): the message, exit 1, the event left unmarked; debug names the code", async () => {
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  const { exitCode, stdout, stderr, api, debug } = await run(ARGS, {
    bodies: [message("d1"), message("d2")],
    marks: [marked, marked],
    show: async () => {
      throw epipe;
    },
  });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 1, stdout: "" });
  assert.equal(stderr, "The harness stopped reading, so the rest of the events wait for the next check.\n");
  assert.deepEqual(api.calls, []);
  assert.deepEqual(debug.events.find(({ event }) => event === "events.show_failed")?.fields, { agent_id: "a1", code: "EPIPE" });
});

test("a failure that isn't the write still fails as one: inbots: message, exit 1", async () => {
  const { exitCode, stderr } = await run(ARGS, {
    bodies: [message("d1")],
    marks: [marked],
    breakInbox: (box) => void (box.fail.deleteEvent = new Error("disk gone")),
  });
  assert.deepEqual({ exitCode, stderr }, { exitCode: 1, stderr: "inbots: disk gone\n" });
});

test("a missing --agent, a positional or an unknown flag exits 2 with the usage, and the ports are never built", async () => {
  for (const [args, why] of [[[], "Missing --agent <id>."], [["a1"], "Unexpected argument 'a1'"], [[...ARGS, "--json"], "Unknown option '--json'"]] as const) {
    const { exitCode, stdout, stderr, portsAsked } = await run([...args]);
    assert.deepEqual({ exitCode, stdout }, { exitCode: 2, stdout: "" }, args.join(" "));
    assert.ok(stderr.startsWith(why), stderr);
    assert.ok(stderr.endsWith("\nUsage: inbots agent events --agent <id>\n"), stderr);
    assert.equal(portsAsked, 0);
  }
});
