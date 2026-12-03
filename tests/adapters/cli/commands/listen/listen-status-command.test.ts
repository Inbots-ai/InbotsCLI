import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createListenStatusCommand } from "../../../../../src/adapters/driving/cli/commands/listen/listen-status-command.ts";
import { signingSecretName } from "../../../../../src/core/signing-secret-name.ts";
import type { Agent } from "../../../../../src/ports/agent.ts";
import type { ListenerActivity, ListenerInfo } from "../../../../../src/ports/listener-lock.ts";
import { fakeAgentInbox } from "../../../../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeListenerLock } from "../../../../support/fake-listener-lock.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const SECRET = "whsec_status_secret_0123";
const RESEARCH = { id: "w1", name: "Research" };
const WRITER: Agent = { id: "a1", username: "writer", description: null, workspace: RESEARCH, webhookUrl: null };
const REVIEWER: Agent = { id: "a2", username: "reviewer", description: null, workspace: { id: "w2", name: "Ops" }, webhookUrl: null };
const at = (hours: number, minutes: number) => new Date(2026, 11, 3, hours, minutes).toISOString();
const LISTENER: ListenerInfo = { instanceId: "i-secret-ish", pid: 4242, port: 7777, controlPort: 50001, url: "https://abc.ngrok.app", startedAt: at(10, 2) };
const DAMAGED = (id: string) => `1 agent can't receive messages: its settings on this machine are damaged.\n\nTo fix it, set it up again:\n  inbots agent setup --agent ${id}\n`;

type SetUp = {
  running?: boolean;
  agents?: Agent[];
  unread?: Record<string, number>;
  withSecret?: string[];
  broken?: string[];
  activity?: ListenerActivity;
  lockThrows?: boolean;
};

async function run(args: string[], options: SetUp = {}) {
  const { agents = [], unread = {}, withSecret = agents.map((a) => a.id), broken = [] } = options;
  const inbox = fakeAgentInbox(agents);
  const signal = new AbortController().signal;
  for (const [id, count] of Object.entries(unread)) for (let i = 0; i < count; i++) await inbox.queueEvent(id, `k${i}`, "{}", signal);
  for (const id of broken) inbox.breakAgent(id, "not valid JSON");
  const signingSecrets = fakeSecretStore(Object.fromEntries(withSecret.map((id) => [signingSecretName(id), SECRET])));
  const lock = fakeListenerLock(options.running === false ? undefined : LISTENER);
  lock.activity = options.activity ?? {};
  if (options.lockThrows) lock.fail.readState = new Error("EACCES: permission denied, open '/Users/ada/.inbots/listener.json'");
  const debug = fakeDebugLog();
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const exitCode = await runCommand(createListenStatusCommand({ ports: () => ({ inbox, lock, signingSecrets, debug: debug.log }) }), args, io, signal);
  const stdout = out.join("");
  const stderr = err.join("");
  debug.assertNoSecrets([SECRET]);
  assert.ok(!`${stdout}${stderr}`.includes("/.inbots/"), "a path reached the output");
  assert.ok(!`${stdout}${stderr}`.includes(SECRET), "a secret reached the output");
  return { exitCode, stdout, stderr, debug };
}

test("running: where, since when, the last event and error, and each agent's waiting events; exit 0", async () => {
  const { exitCode, stdout, stderr } = await run([], {
    agents: [WRITER, REVIEWER],
    unread: { a1: 2, a2: 1 },
    activity: { lastEventAt: at(10, 15), lastError: { at: at(10, 12), message: "An event for writer didn't come from Inbots (wrong signature)" } },
  });
  assert.equal(
    stdout,
    "Running at https://abc.ngrok.app (port 7777) since 10:02, process 4242.\nLast event: 10:15.\n" +
      "Last error: 10:12, An event for writer didn't come from Inbots (wrong signature).\n\n" +
      "WORKSPACE   AGENT      WAITING FOR THE AGENT\nResearch    writer     2 events\nOps         reviewer   1 event\n",
  );
  assert.equal(stderr, "");
  assert.equal(exitCode, 0);
});

test("stopped: Not running., no last event yet, 0 events; exit 1", async () => {
  const { exitCode, stdout } = await run([], { running: false, agents: [WRITER], withSecret: [] });
  assert.equal(stdout, "Not running.\nLast event: none yet.\n\nWORKSPACE   AGENT    WAITING FOR THE AGENT\nResearch    writer   0 events\n");
  assert.equal(exitCode, 1);
});

test("a last error that ends in a period isn't given a second one", async () => {
  const { stdout } = await run([], { activity: { lastError: { at: at(10, 12), message: "writer's settings on this machine are damaged." } } });
  assert.ok(stdout.includes("Last error: 10:12, writer's settings on this machine are damaged.\n"), stdout);
});

test("unreadable agents and agents missing their secret while running share the damaged block; the latter stay in the table", async () => {
  const { stdout, stderr } = await run([], { agents: [WRITER], withSecret: [], broken: ["a9"] });
  assert.ok(stdout.includes("Research    writer   0 events\n"), stdout);
  assert.equal(
    stderr,
    "\n2 agents can't receive messages: their settings on this machine are damaged.\n\nTo fix them, set each up again:\n" +
      "  inbots agent setup --agent a9\n  inbots agent setup --agent a1\n",
  );
  assert.equal((await run([], { running: false, agents: [WRITER], withSecret: [] })).stderr, "", "no secret while stopped is normal");
  assert.equal((await run([], { running: false, broken: ["a9"] })).stderr.endsWith(DAMAGED("a9")), true);
});

test("no agents set up: says so on stdout, the setup hint on stderr", async () => {
  const { stdout, stderr } = await run([], { running: false });
  assert.equal(stdout, "Not running.\nLast event: none yet.\n\nNo agents are set up on this machine.\n");
  assert.equal(stderr, "\nTo set one up, run:\n  inbots agent setup --agent <id>\n");
});

test("an unreadable state exits 1 with the debug hint, and the reason goes to debug only", async () => {
  const { exitCode, stdout, stderr, debug } = await run([], { lockThrows: true });
  assert.equal(stdout, "");
  assert.equal(stderr, "Can't read the listener's state on this machine.\n\nTo see why, run:\n  INBOTS_DEBUG=1 inbots listen status\n");
  assert.equal(exitCode, 1);
  assert.ok(debug.events.some((e) => e.event === "listen.status_failed"));
});

test("--json: the status, listener, activity, agents and damaged, with no path, instance id or control port; same exit codes", async () => {
  const { exitCode, stdout } = await run(["--json"], { agents: [WRITER], unread: { a1: 1 }, withSecret: [], broken: ["a9"], activity: { lastEventAt: at(10, 15) } });
  assert.deepEqual(JSON.parse(stdout), {
    status: "running",
    listener: { url: "https://abc.ngrok.app", port: 7777, pid: 4242, startedAt: at(10, 2) },
    activity: { lastEventAt: at(10, 15) },
    agents: [{ id: "a1", username: "writer", workspace: RESEARCH, unread: 1, damaged: true }],
    damaged: [{ id: "a9", reason: "not valid JSON" }],
  });
  assert.ok(!/instanceId|controlPort|i-secret-ish/.test(stdout));
  assert.equal(exitCode, 0);
  const stopped = await run(["--json"], { running: false });
  assert.deepEqual(JSON.parse(stopped.stdout), { status: "stopped", activity: {}, agents: [], damaged: [] });
  assert.equal(stopped.exitCode, 1);
});
