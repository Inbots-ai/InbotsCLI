import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createAgentSetupCommand } from "../../../../../src/adapters/driving/cli/commands/agent/agent-setup-command.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../../../../src/core/stored-cli-sign-in.ts";
import type { Agent } from "../../../../../src/ports/agent.ts";
import type { ApiFailure, InbotsApi } from "../../../../../src/ports/inbots-api.ts";
import type { ListenerInfo } from "../../../../../src/ports/listener-lock.ts";
import { fakeAgentInbox, type FakeAgentInbox } from "../../../../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../../../../support/fake-inbots-api.ts";
import { fakeListenerLock } from "../../../../support/fake-listener-lock.ts";
import { fakeSecretStore, type FakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const SIGNING_SECRET = "whsec_0123456789abcdef";
const NEW_KEY = "inb_agent_new_key_0123456789";
const RESEARCH = { id: "w1", name: "Research" };
const BOT: Agent = { id: "a1", username: "research-bot", description: "Reads papers", workspace: RESEARCH, webhookUrl: null };
const LISTENER: ListenerInfo = { instanceId: "i1", pid: 42, port: 7777, controlPort: 50123, url: "https://abc.ngrok.app", startedAt: "2026-12-02T00:00:00Z" };
const ARGS = ["--agent", "a1"];

const FOUND: InbotsApiScript = { listWorkspaces: [{ ok: true, data: [{ ...RESEARCH, role: "owner" }] }], listAgents: [{ ok: true, data: [BOT] }] };
const SET: InbotsApiScript = { ...FOUND, setWebhook: [{ ok: true, data: { status: "set", secret: SIGNING_SECRET } }] };
const ISSUED: InbotsApiScript["rotateAgentKey"] = [{ ok: true, data: { status: "issued", apiKey: NEW_KEY } }];
const fail = (type: ApiFailure["type"], reason = `${type} reason`) => ({ ok: false as const, failure: { type, reason } });

type SetUp = {
  script?: InbotsApiScript;
  listener?: ListenerInfo;
  signedIn?: boolean;
  breakPorts?: (ports: { inbox: FakeAgentInbox; signingSecrets: FakeSecretStore }) => void;
  signal?: AbortSignal;
};

/** Runs the command once. Checks no secret reaches stderr or debug, the token reaches nothing, and the sign-in is only read. */
async function run(args: string[], { script = FOUND, listener, signedIn = true, breakPorts, signal = new AbortController().signal }: SetUp = {}) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(signedIn ? { [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "ada", email: "ada@example.com" } }) } : {});
  const signingSecrets = fakeSecretStore({}, { type: "file", path: "/home/ada/.inbots/credentials.json" });
  const inbox = fakeAgentInbox();
  breakPorts?.({ inbox, signingSecrets });
  const debug = fakeDebugLog();
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const command = createAgentSetupCommand({ ports: () => ({ api, secrets, signingSecrets, inbox, lock: fakeListenerLock(listener), debug: debug.log }) });
  const exitCode = await runCommand(command, args, io, signal);
  const stdout = out.join("");
  const stderr = err.join("");
  debug.assertNoSecrets([TOKEN, SIGNING_SECRET, NEW_KEY]);
  for (const secret of [TOKEN, SIGNING_SECRET, NEW_KEY]) assert.ok(!stderr.includes(secret), "a secret reached stderr");
  for (const secret of [TOKEN, SIGNING_SECRET]) assert.ok(!stdout.includes(secret), "a secret reached stdout");
  assert.ok(secrets.calls.every((call) => call.method === "read"), "the CLI sign-in is only ever read");
  return { exitCode, stdout, stderr, api, inbox, signingSecrets };
}

const methods = (api: InbotsApi & { calls: { method: string }[] }) => api.calls.map((call) => call.method);

test("set up with no listener running: saved here, no webhook call, the listen command next; exit 0, stdout empty", async () => {
  const { exitCode, stdout, stderr, api, inbox } = await run(ARGS);
  assert.deepEqual({ exitCode, stdout }, { exitCode: 0, stdout: "" });
  assert.equal(
    stderr,
    "Set up research-bot (Research) on this machine. Its messages wait in Inbots until a listener runs.\n\nTo start one, run:\n  inbots listen --url <your public url>\n",
  );
  assert.deepEqual(methods(api), ["listWorkspaces", "listAgents"]);
  assert.deepEqual(inbox.agents.get("a1"), BOT);
});

test("set up with a listener running: names the listener's URL; the signing secret is saved, never shown", async () => {
  const { exitCode, stdout, stderr, signingSecrets } = await run(ARGS, { script: SET, listener: LISTENER });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 0, stdout: "" });
  assert.equal(stderr, "Set up research-bot (Research) on this machine. The listener at https://abc.ngrok.app now receives its messages.\n");
  assert.equal(signingSecrets.secrets.get("agent:a1:webhook"), SIGNING_SECRET);
});

test("--new-key: the key alone on stdout, once; the old-key warning on stderr", async () => {
  const { exitCode, stdout, stderr } = await run([...ARGS, "--new-key"], { script: { ...FOUND, rotateAgentKey: ISSUED } });
  assert.equal(exitCode, 0);
  assert.equal(stdout, `${NEW_KEY}\n`);
  assert.ok(
    stderr.endsWith(
      "research-bot's old key has stopped working. Copy this new key now: Inbots shows it only once. Put it in the agent's MCP settings as its API key.\n",
    ),
    stderr,
  );
});

test("--json success: one line with the agent object, webhook and listenerUrl; the key only with --new-key; nothing on stderr", async () => {
  const on = await run([...ARGS, "--json"], { script: SET, listener: LISTENER });
  assert.equal(on.stderr, "");
  assert.deepEqual(JSON.parse(on.stdout), {
    agent: { id: "a1", username: "research-bot", description: "Reads papers", workspace: RESEARCH },
    webhook: "on",
    listenerUrl: "https://abc.ngrok.app",
  });
  const keyed = await run([...ARGS, "--json", "--new-key"], { script: { ...FOUND, rotateAgentKey: ISSUED } });
  assert.equal(keyed.stderr, "");
  assert.deepEqual(JSON.parse(keyed.stdout), {
    agent: { id: "a1", username: "research-bot", description: "Reads papers", workspace: RESEARCH },
    webhook: "listener_not_running",
    apiKey: NEW_KEY,
  });
});

const retry = (args: string[]) => `\n\nTo try again, run:\n  inbots agent setup ${args.join(" ")}\n`;

// Every failure row of §2.3: text, --json reason, exit code.
const FAILURES: { row: string; args?: string[]; setUp: SetUp; text: string; reason: string; exitCode?: number }[] = [
  {
    row: "not_found, find",
    setUp: { script: { ...FOUND, listAgents: [{ ok: true, data: [] }] } },
    text: "None of your workspaces has an agent with that id.\n\nTo see your workspaces, run:\n  inbots workspace list\n",
    reason: "not_found:find",
  },
  {
    row: "not_found, webhook",
    setUp: { script: { ...FOUND, setWebhook: [{ ok: true, data: { status: "not_found" } }] }, listener: LISTENER },
    text: "research-bot was removed from Inbots while it was being set up.\n",
    reason: "not_found:webhook",
  },
  {
    row: "not_found, new_key",
    args: [...ARGS, "--new-key"],
    setUp: { script: { ...FOUND, rotateAgentKey: [{ ok: true, data: { status: "not_found" } }] } },
    text: "research-bot was removed from Inbots before a new key was made.\n",
    reason: "not_found:new_key",
  },
  {
    row: "archived",
    setUp: { script: { ...FOUND, listAgents: [{ ok: true, data: [{ ...BOT, archived: true }] }] } },
    text: "research-bot (Research) is archived. Restore it on the dashboard first.\n\nThen set it up again:\n  inbots agent setup --agent a1\n",
    reason: "archived",
  },
  {
    row: "refused, webhook",
    setUp: { script: { ...FOUND, setWebhook: [{ ok: true, data: { status: "refused", message: "URL must be https" } }] }, listener: LISTENER },
    text: `Inbots refused research-bot's webhook (URL must be https). Its key is unchanged.${retry(ARGS)}`,
    reason: "refused:webhook",
  },
  {
    row: "refused, new_key",
    args: [...ARGS, "--new-key"],
    setUp: { script: { ...FOUND, rotateAgentKey: [{ ok: true, data: { status: "refused", message: "Agent is archived" } }] } },
    text: `Inbots refused a new key for research-bot (Agent is archived). It's set up here and its old key still works.${retry([...ARGS, "--new-key"])}`,
    reason: "refused:new_key",
  },
  {
    row: "not_saved, inbox",
    setUp: { breakPorts: ({ inbox }) => void (inbox.fail.saveAgent = Object.assign(new Error("EACCES: permission denied, open '/home/ada/.inbots/agents/a1/agent.json'"), { code: "EACCES" })) },
    text: `Couldn't save research-bot on this machine (permission denied). Nothing on Inbots changed.${retry(ARGS)}`,
    reason: "not_saved:inbox",
  },
  {
    row: "not_saved, secret",
    setUp: { script: SET, listener: LISTENER, breakPorts: ({ signingSecrets }) => void (signingSecrets.fail.write = Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })) },
    text: `Couldn't save research-bot's signing secret on this machine (the disk is full). Its messages fail at the listener until it's saved.${retry(ARGS)}`,
    reason: "not_saved:secret",
  },
  {
    row: "key_outcome_unknown",
    args: [...ARGS, "--new-key"],
    setUp: { script: { ...FOUND, rotateAgentKey: [fail("outcome_unknown", "didn't answer within 10 s")] } },
    text: "Inbots may have made a new key for research-bot, but it didn't arrive. Its old key may have stopped working.\n\nTo get a working key, run:\n  inbots agent setup --agent a1 --new-key\n",
    reason: "key_outcome_unknown",
  },
  {
    row: "failed, find",
    setUp: { script: { ...FOUND, listAgents: [fail("unavailable", "ECONNREFUSED")] } },
    text: `Can't reach Inbots (ECONNREFUSED). Nothing was changed.${retry(ARGS)}`,
    reason: "unavailable",
  },
  {
    row: "failed, webhook",
    setUp: { script: { ...FOUND, setWebhook: [fail("rejected", "HTTP 403: Forbidden")] }, listener: LISTENER },
    text: `Inbots turned down the request (HTTP 403: Forbidden). research-bot is saved here, but its webhook may not be on. Its key is unchanged.${retry(ARGS)}`,
    reason: "rejected",
  },
  {
    row: "failed, new_key",
    args: [...ARGS, "--new-key"],
    setUp: { script: { ...FOUND, rotateAgentKey: [fail("unavailable", "ECONNREFUSED")] } },
    text: `Can't reach Inbots (ECONNREFUSED). It's set up here and its old key still works.${retry([...ARGS, "--new-key"])}`,
    reason: "unavailable",
  },
  {
    row: "not_signed_in",
    setUp: { signedIn: false },
    text: "You're not signed in to Inbots.\n\nTo sign in, run:\n  inbots auth login\n",
    reason: "not_signed_in",
  },
  {
    row: "sign-in expired",
    setUp: { script: { listWorkspaces: [fail("sign_in_invalid")] } },
    text: "Your Inbots sign-in has expired or was revoked.\n\nTo sign in again, run:\n  inbots auth login\n",
    reason: "sign_in_invalid",
  },
];

for (const { row, args = ARGS, setUp, text, reason, exitCode = 1 } of FAILURES) {
  test(`${row}: its text on stderr, nothing on stdout, exit ${exitCode}`, async () => {
    const result = await run(args, setUp);
    assert.deepEqual({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }, { exitCode, stdout: "", stderr: text });
  });

  test(`${row}, with --json: one {ok:false, reason:"${reason}"} line on stderr whose message is the headline`, async () => {
    const result = await run([...args, "--json"], setUp);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.stdout, "");
    const parsed = JSON.parse(result.stderr);
    assert.deepEqual({ ok: parsed.ok, reason: parsed.reason }, { ok: false, reason });
    assert.equal(parsed.message, text.split("\n")[0]);
  });
}

test("a fs error's path never reaches the output: plain words only", async () => {
  const { stderr } = await run(ARGS, FAILURES.find(({ row }) => row === "not_saved, inbox")!.setUp);
  assert.ok(!stderr.includes("/.inbots/"), stderr);
});

test("key_outcome_unknown after Ctrl-C: the same text, exit 130", async () => {
  const controller = new AbortController();
  const script: InbotsApiScript = {
    ...FOUND,
    rotateAgentKey: [
      () => {
        controller.abort();
        return fail("outcome_unknown", "cancelled");
      },
    ],
  };
  const { exitCode, stdout, stderr } = await run([...ARGS, "--new-key"], { script, signal: controller.signal });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 130, stdout: "" });
  assert.match(stderr, /^Inbots may have made a new key for research-bot/);
});

test("a missing --agent, a positional or an unknown flag exits 2 with the usage, and calls nothing", async () => {
  for (const [args, why] of [[[], "Missing --agent <id>."], [["a1"], "Unexpected argument 'a1'"], [[...ARGS, "--workspace", "w1"], "Unknown option '--workspace'"]] as const) {
    const { exitCode, stdout, stderr, api, inbox } = await run([...args]);
    assert.deepEqual({ exitCode, stdout }, { exitCode: 2, stdout: "" }, args.join(" "));
    assert.ok(stderr.startsWith(why), stderr);
    assert.ok(stderr.endsWith("\nUsage: inbots agent setup --agent <id> [options]\n"), stderr);
    assert.deepEqual(api.calls, []);
    assert.deepEqual(inbox.calls, []);
  }
});
