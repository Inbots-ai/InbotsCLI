import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createListenCommand } from "../../../../../src/adapters/driving/cli/commands/listen/listen-command.ts";
import type { StopSignals } from "../../../../../src/adapters/driving/cli/stop-signals.ts";
import type { ListenServers } from "../../../../../src/core/networking/listen.ts";
import type { ReceivedEvent, ReceiveResult } from "../../../../../src/core/networking/receive-event.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../../../../src/core/stored-cli-sign-in.ts";
import type { Agent } from "../../../../../src/ports/agent.ts";
import type { WebhookClear, WebhookSet } from "../../../../../src/ports/inbots-api.ts";
import type { ListenerInfo } from "../../../../../src/ports/listener-lock.ts";
import { fakeAgentInbox } from "../../../../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../../../../support/fake-inbots-api.ts";
import { fakeListenerLock } from "../../../../support/fake-listener-lock.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const SECRET = "whsec_listen_secret_0123";
const URL = "https://abc.ngrok.app";
const USAGE = "Usage: inbots listen --url <public url> [--port <port>] [--force] [--json]";
const RESEARCH = { id: "w1", name: "Research" };
const WRITER: Agent = { id: "a1", username: "writer", description: null, workspace: RESEARCH, webhookUrl: null };
const REVIEWER: Agent = { id: "a2", username: "reviewer", description: null, workspace: { id: "w2", name: "Ops" }, webhookUrl: null };
const NOW = new Date(2026, 11, 3, 10, 15, 30);
const set: ScriptedAnswer<WebhookSet> = { ok: true, data: { status: "set", secret: SECRET } };
const cleared: ScriptedAnswer<WebhookClear> = { ok: true, data: { status: "cleared" } };
const sign = (body: string) => `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;

type Controls = { event(event: ReceivedEvent): Promise<ReceiveResult>; stopRequest(): void; abort(): void };
type SetUp = {
  agents?: Agent[];
  broken?: string[];
  setWebhook?: ScriptedAnswer<WebhookSet>[];
  clearWebhook?: ScriptedAnswer<WebhookClear>[];
  holder?: ListenerInfo;
  signedIn?: boolean;
  hookPortInUse?: boolean;
  claimThrows?: boolean;
  queueThrows?: boolean;
  whileRunning?: (controls: Controls) => Promise<void> | void;
};

/** Runs inbots listen against the real core with fakes; checks no secret or ~/.inbots path reaches any output. */
async function run(args: string[], options: SetUp = {}) {
  const { agents = [], broken = [], signedIn = true } = options;
  const inbox = fakeAgentInbox(agents);
  for (const id of broken) inbox.breakAgent(id, "not valid JSON");
  const api = fakeInbotsApi({ setWebhook: options.setWebhook ?? agents.map(() => set), clearWebhook: options.clearWebhook ?? agents.map(() => cleared) });
  const secrets = fakeSecretStore(signedIn ? { [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "ada", email: "ada@example.com" } }) } : {});
  const signingSecrets = fakeSecretStore();
  const lock = fakeListenerLock(options.holder);
  if (options.queueThrows) inbox.fail.queueEvent = new Error("ENOSPC: no space left on device, write '/Users/ada/.inbots/agents/a1/tmp/x'");
  if (options.claimThrows) lock.fail.claim = new Error("EACCES: permission denied, open '/Users/ada/.inbots/listener.lock'");
  const debug = fakeDebugLog();
  const controller = new AbortController();
  let onEvent!: (event: ReceivedEvent) => Promise<ReceiveResult>;
  let onStop!: () => void;
  const servers: ListenServers = {
    async startControlServer(control) {
      onStop = control.onStop;
      return { port: 50000, close: async () => {} };
    },
    async startHookServer(_port, handler) {
      if (options.hookPortInUse) return { ok: false, type: "port_in_use" };
      onEvent = handler;
      return { ok: true, close: async () => {} };
    },
  };
  const signalCalls: string[] = [];
  const signals: StopSignals = {
    warnOnQuit(text) {
      signalCalls.push(`warnOnQuit ${text}`);
      // Started: run the scenario, then stop by signal unless it stopped itself.
      setImmediate(async () => {
        await options.whileRunning?.({ event: (e) => onEvent(e), stopRequest: () => onStop(), abort: () => controller.abort() });
        controller.abort();
      });
    },
    ignoreBrokenPipeAfterHangup: () => void signalCalls.push("ignoreBrokenPipeAfterHangup"),
  };
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const command = createListenCommand({ ports: () => ({ api, secrets, signingSecrets, inbox, lock, debug: debug.log }), servers, signals, now: () => NOW, debug: debug.log });
  const exitCode = await runCommand(command, args, io, controller.signal);
  const stdout = out.join("");
  const stderr = err.join("");
  const secretValues = [TOKEN, SECRET, ...(lock.stopToken === undefined ? [] : [lock.stopToken])];
  debug.assertNoSecrets(secretValues);
  for (const value of secretValues) assert.ok(!stdout.includes(value) && !stderr.includes(value), "a secret reached the output");
  assert.ok(!stdout.includes("/.inbots/") && !stderr.includes("/.inbots/"), "a path reached the output");
  return { exitCode, stdout, stderr, signalCalls, debug };
}

const ARGS = ["--url", URL];
const STARTED = `Listening at ${URL} (port 7777). Keep this terminal open; Ctrl-C stops it.\n\nAgent webhooks\n`;

test("each usage error exits 2 with its message and the usage line, and nothing starts", async () => {
  const cases: [string[], string][] = [
    [[], "inbots listen needs --url, the public URL of your tunnel."],
    [["--url", "abc.ngrok.app"], "--url must be a full URL such as https://abc.ngrok.app, with no ?query or #fragment."],
    [["--url", `${URL}?x=1`], "--url must be a full URL such as https://abc.ngrok.app, with no ?query or #fragment."],
    [["--url", `${URL}#top`], "--url must be a full URL such as https://abc.ngrok.app, with no ?query or #fragment."],
    [["--url", "ftp://abc"], "--url must be a full URL such as https://abc.ngrok.app, with no ?query or #fragment."],
    [[...ARGS, "--port", "0"], "--port must be a number from 1 to 65535."],
    [[...ARGS, "--port", "65536"], "--port must be a number from 1 to 65535."],
    [[...ARGS, "--port", "80a"], "--port must be a number from 1 to 65535."],
    [[...ARGS, "--port", "0x50"], "--port must be a number from 1 to 65535."],
    [[...ARGS, "--port", "1e3"], "--port must be a number from 1 to 65535."],
    [[...ARGS, "--port", " 80 "], "--port must be a number from 1 to 65535."],
  ];
  for (const [args, message] of cases) {
    const { exitCode, stderr, stdout, signalCalls } = await run(args);
    assert.equal(exitCode, 2, args.join(" "));
    assert.equal(stderr, `${message}\n\n${USAGE}\n`);
    assert.equal(stdout, "");
    assert.deepEqual(signalCalls, []);
  }
});

test("started and stopped by Ctrl-C: the webhooks table, the damaged block, Events, then the stop table and Stopped.; exit 0 when all are off", async () => {
  const { exitCode, stderr, stdout } = await run(ARGS, { agents: [WRITER, REVIEWER] });
  assert.equal(stdout, "");
  assert.equal(
    stderr,
    STARTED +
      "WORKSPACE   AGENT      WEBHOOK\nResearch    writer     on\nOps         reviewer   on\n" +
      "\nEvents\n" +
      "\nStopping: turning webhooks off\n" +
      "WORKSPACE   AGENT      WEBHOOK\nResearch    writer     off\nOps         reviewer   off\n" +
      "\nStopped.\n",
  );
  assert.equal(exitCode, 0);
});

test("an unreadable agent isn't a row: it gets the damaged block at start and at stop, and exits 1", async () => {
  const { exitCode, stderr } = await run(ARGS, { agents: [WRITER], broken: ["a9"] });
  const damaged = "1 agent can't receive messages: its settings on this machine are damaged.\n\nTo fix it, set it up again:\n  inbots agent setup --agent a9\n";
  assert.equal(
    stderr,
    STARTED +
      "WORKSPACE   AGENT    WEBHOOK\nResearch    writer   on\n\n" +
      damaged +
      "\nEvents\n" +
      "\nStopping: turning webhooks off\nWORKSPACE   AGENT    WEBHOOK\nResearch    writer   off\n\n" +
      damaged +
      "\nStopped.\n",
  );
  assert.equal(exitCode, 1);
});

test("with no agents set up, a hint replaces the table", async () => {
  const { exitCode, stderr } = await run(ARGS);
  assert.equal(
    stderr,
    STARTED +
      "No agents are set up on this machine yet. Set one up while this runs:\n  inbots agent setup --agent <id>\n" +
      "\nEvents\n\nStopping: turning webhooks off\n\nStopped.\n",
  );
  assert.equal(exitCode, 0);
});

test("a webhook that isn't turned on shows why in its row", async () => {
  const { stderr } = await run(ARGS, { agents: [WRITER], setWebhook: [{ ok: true, data: { status: "refused", message: "This agent is archived." } }] });
  assert.ok(stderr.includes("Research    writer   not on: This agent is archived.\n"), stderr);
});

test("each event outcome prints its line, padded to the widest label; a duplicate prints nothing", async () => {
  const body = '{"messageId":"m1"}';
  const { stderr } = await run(ARGS, {
    agents: [WRITER, REVIEWER],
    async whileRunning({ event }) {
      await event({ agentId: "a1", body, signature: sign(body) });
      await event({ agentId: "a1", body, signature: sign(body) }); // duplicate
      await event({ agentId: "a1", body, signature: "sha256=00" });
      await event({ agentId: "zz", body, signature: sign(body) });
    },
  });
  const events = stderr.slice(stderr.indexOf("Events\n") + "Events\n".length, stderr.indexOf("\nStopping"));
  assert.equal(
    events,
    "10:15:30  Research · writer   message received\n" +
      "10:15:30  Research · writer   refused: it didn't come from Inbots (wrong signature)\n" +
      "10:15:30  an agent            refused: it isn't set up on this machine\n",
  );
});

test("a missing secret and an unreadable agent print the setup command; a core throw prints the retry line", async () => {
  const body = "{}";
  const { stderr } = await run(ARGS, {
    agents: [WRITER],
    broken: ["a9"],
    setWebhook: [{ ok: true, data: { status: "refused", message: "nope" } }],
    async whileRunning({ event }) {
      await event({ agentId: "a1", body, signature: sign(body) }); // no secret saved: the webhook was refused
      await event({ agentId: "a9", body, signature: sign(body) });
    },
  });
  assert.ok(stderr.includes("10:15:30  Research · writer   refused: its settings on this machine are damaged; run inbots agent setup --agent a1\n"), stderr);
  assert.ok(stderr.includes("10:15:30  an agent            refused: its settings on this machine are damaged; run inbots agent setup --agent a9\n"), stderr);
});

test("an event that couldn't be saved prints the retry line, and the hook still answers with an error", async () => {
  const body = "{}";
  const { stderr } = await run(ARGS, {
    agents: [WRITER],
    queueThrows: true,
    async whileRunning({ event }) {
      await assert.rejects(event({ agentId: "a1", body, signature: sign(body) }));
    },
  });
  assert.ok(stderr.includes("10:15:30  Research · writer   couldn't save it on this machine; Inbots will retry\n"), stderr);
  assert.ok(!stderr.includes("ENOSPC"), "the raw reason reached the output");
});

test("an agent name with a terminal escape is escaped in its event line", async () => {
  const body = "{}";
  const evil: Agent = { ...WRITER, username: "wri\u001b[31mter" };
  const { stderr } = await run(ARGS, { agents: [evil], async whileRunning({ event }) {
    await event({ agentId: "a1", body, signature: sign(body) });
  } });
  assert.ok(stderr.includes("Research · wri\\u001b[31mter   message received\n"), stderr);
  assert.ok(!stderr.includes("\u001b"), "a raw escape reached the terminal");
});

test("a stop request prints the --force line and exits 0", async () => {
  const { exitCode, stderr } = await run(ARGS, { agents: [WRITER], whileRunning: ({ stopRequest }) => stopRequest() });
  assert.ok(stderr.endsWith("\nStopped by inbots listen --force from another terminal.\n"), stderr);
  assert.equal(exitCode, 0);
});

test("a webhook not turned off names the agent, gives the restart line with the user's url and port, and exits 1", async () => {
  const { exitCode, stderr } = await run([...ARGS, "--port", "8080"], {
    agents: [WRITER, REVIEWER],
    clearWebhook: [{ ok: false, failure: { type: "unavailable", reason: "couldn't reach Inbots" } }, cleared],
  });
  assert.ok(
    stderr.endsWith(
      "WORKSPACE   AGENT      WEBHOOK\nResearch    writer     not off: couldn't reach Inbots\nOps         reviewer   off\n" +
        "\nStopped.\n" +
        "\nCouldn't turn the webhook off for writer. Inbots keeps sending to this URL until it gives up.\n\n" +
        `To fix it, start the listener and stop it again:\n  inbots listen --url ${URL} --port 8080\n`,
    ),
    stderr,
  );
  assert.equal(exitCode, 1);
});

test("failures before start exit 1 with their exact text and never set the quit warning", async () => {
  const startedAt = new Date(2026, 11, 3, 10, 2).toISOString();
  const holder: ListenerInfo = { instanceId: "i-old", pid: 4242, port: 7777, controlPort: 50001, url: "https://old.ngrok.app", startedAt };
  const running = await run(ARGS, { holder });
  assert.equal(
    running.stderr,
    "A listener is already running on this machine (https://old.ngrok.app, port 7777, since 10:02).\n\nTo replace it, run:\n" +
      `  inbots listen --url ${URL} --port 7777 --force\n`,
  );
  assert.deepEqual([running.exitCode, running.signalCalls], [1, []]);

  const inUse = await run(ARGS, { hookPortInUse: true });
  assert.equal(
    inUse.stderr,
    `Port 7777 is already in use by another program.\n\nTo use another port (point your tunnel at it too), run:\n  inbots listen --url ${URL} --port <other port>\n`,
  );
  assert.deepEqual([inUse.exitCode, inUse.signalCalls], [1, []]);

  const signedOut = await run(ARGS, { signedIn: false });
  assert.equal(signedOut.exitCode, 1);
  assert.ok(signedOut.stderr.includes("inbots auth login"), signedOut.stderr);

  const thrown = await run(ARGS, { claimThrows: true });
  assert.equal(
    thrown.stderr,
    `Couldn't start the listener on this machine.\n\nTo see why, run:\n  INBOTS_DEBUG=1 inbots listen --url ${URL} --port 7777\n`,
  );
  assert.equal(thrown.exitCode, 1);
  assert.ok(thrown.debug.events.some((e) => e.event === "listen.start_failed"), "the reason went to debug");
});

test("the quit warning and the broken-pipe guard are set after start, naming the url", async () => {
  const { signalCalls } = await run(ARGS, { agents: [WRITER] });
  assert.deepEqual(signalCalls, [
    `warnOnQuit Quitting without turning the webhooks off. Inbots keeps sending to ${URL} until you start the listener again.\n`,
    "ignoreBrokenPipeAfterHangup",
  ]);
});

test("--json: started and stopped lines on stdout, with no stop token, instance id or control port; a failure is JSON on stderr", async () => {
  const { exitCode, stdout } = await run([...ARGS, "--json"], { agents: [WRITER], broken: ["a9"] });
  const [started, stopped] = stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  const writer = { id: "a1", username: "writer", workspace: RESEARCH };
  const unreadable = { agentId: "a9", result: "failed", reason: "its settings on this machine are damaged" };
  assert.deepEqual(started, { event: "started", url: URL, port: 7777, pid: process.pid, webhooks: [unreadable, { agent: writer, result: "on" }] });
  assert.deepEqual(stopped, { event: "stopped", by: "signal", webhooks: [unreadable, { agent: writer, result: "off" }] });
  assert.ok(!/instanceId|controlPort|stopToken/.test(stdout));
  assert.equal(exitCode, 1);

  const failed = await run([...ARGS, "--json"], { hookPortInUse: true });
  assert.deepEqual(JSON.parse(failed.stderr), { ok: false, reason: "port_in_use", message: "Port 7777 is already in use by another program." });
});
