import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createAgentListCommand } from "../../../../../src/adapters/driving/cli/commands/agent/agent-list-command.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../../../../src/core/stored-cli-sign-in.ts";
import type { Agent } from "../../../../../src/ports/agent.ts";
import type { ApiFailure, ListedAgent, Workspace } from "../../../../../src/ports/inbots-api.ts";
import { fakeAgentInbox } from "../../../../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../../../../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const RESEARCH = { id: "w1", name: "Research" };
const WORKSPACES: Workspace[] = [{ ...RESEARCH, role: "owner" }];
const BOT: Agent = { id: "a1", username: "research-bot", description: "Reads papers", workspace: RESEARCH, webhookUrl: null };
const SCOUT: Agent = { ...BOT, id: "a2", username: "scout", description: null };
const OLD: Agent = { ...BOT, id: "a3", username: "old-bot" };
const ARGS = ["--workspace", "w1"];

type SetUp = { agents?: ScriptedAnswer<ListedAgent[]>; workspaces?: ScriptedAnswer<Workspace[]>; local?: Agent[]; broken?: string[]; signedIn?: boolean };

/** Runs the command once; checks the token never reaches any output and the sign-in is only read. */
async function run(args: string[], { agents = { ok: true, data: [BOT, SCOUT] }, workspaces = { ok: true, data: WORKSPACES }, local = [], broken = [], signedIn = true }: SetUp = {}) {
  const api = fakeInbotsApi({ listWorkspaces: [workspaces], listAgents: [agents] });
  const secrets = fakeSecretStore(signedIn ? { [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "ada", email: "ada@example.com" } }) } : {});
  const inbox = fakeAgentInbox(local);
  for (const id of broken) inbox.breakAgent(id, "not valid JSON");
  const debug = fakeDebugLog();
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const exitCode = await runCommand(createAgentListCommand({ ports: () => ({ api, secrets, inbox, debug: debug.log }) }), args, io, new AbortController().signal);
  const stdout = out.join("");
  const stderr = err.join("");
  debug.assertNoSecrets([TOKEN]);
  assert.ok(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), "the token reached the output");
  assert.ok(secrets.calls.every((call) => call.method === "read"));
  return { exitCode, stdout, stderr, api, inbox };
}

const fail = (type: ApiFailure["type"]): ScriptedAnswer<never> => ({ ok: false, failure: { type, reason: `${type} reason` } });

test("listed: a WORKSPACE / AGENT / SET UP HERE / ID table on stdout, yes, no or damaged per agent; exit 0", async () => {
  const { exitCode, stdout, stderr } = await run(ARGS, { agents: { ok: true, data: [BOT, SCOUT, OLD] }, local: [BOT], broken: ["a3"] });
  assert.equal(exitCode, 0);
  assert.equal(
    stdout,
    "WORKSPACE   AGENT          SET UP HERE   ID\n" +
      "Research    research-bot   yes           a1\n" +
      "Research    scout          no            a2\n" +
      "Research    old-bot        damaged       a3\n",
  );
  assert.equal(stderr, "1 agent can't receive messages: its settings on this machine are damaged.\n\nTo fix it, set it up again:\n  inbots agent setup --agent a3\n");
});

test("listed with nothing damaged: nothing on stderr", async () => {
  const { stderr } = await run(ARGS, { local: [BOT] });
  assert.equal(stderr, "");
});

test("archived agents aren't listed", async () => {
  const { stdout } = await run(ARGS, { agents: { ok: true, data: [BOT, { ...SCOUT, archived: true }] } });
  assert.equal(stdout.split("\n").length, 3, stdout);
  assert.ok(!stdout.includes("scout"));
});

test("names are escaped, so a newline or terminal escape in a name can't break the table", async () => {
  const { stdout } = await run(ARGS, { agents: { ok: true, data: [{ ...BOT, username: "evil\n\u001b[31m" }] } });
  assert.equal(stdout.split("\n").length, 3, stdout);
  assert.ok(stdout.includes("evil\\u000a\\u001b[31m"));
});

test("listed, no agents: the create command for this workspace on stderr, nothing on stdout; exit 0", async () => {
  const { exitCode, stdout, stderr } = await run(ARGS, { agents: { ok: true, data: [] } });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 0, stdout: "" });
  assert.equal(stderr, "Research has no agents yet.\n\nTo create one, run:\n  inbots agent create --name <name> --workspace w1\n");
});

test("listed, no agents but a damaged one on this machine: both blocks, a blank line apart", async () => {
  const { stderr } = await run(ARGS, { agents: { ok: true, data: [] }, broken: ["a3", "a4"] });
  assert.equal(
    stderr,
    "Research has no agents yet.\n\nTo create one, run:\n  inbots agent create --name <name> --workspace w1\n\n" +
      "2 agents can't receive messages: their settings on this machine are damaged.\n\nTo fix them, set each up again:\n  inbots agent setup --agent a3\n  inbots agent setup --agent a4\n",
  );
});

test("--json: the workspace, each agent with setUpHere, and damaged with its reason but no path; nothing on stderr", async () => {
  const { exitCode, stdout, stderr } = await run([...ARGS, "--json"], { agents: { ok: true, data: [BOT, SCOUT, OLD] }, local: [BOT], broken: ["a3"] });
  assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: "" });
  assert.ok(!stdout.includes("/.inbots/"), "no path in --json");
  assert.deepEqual(JSON.parse(stdout), {
    workspace: RESEARCH,
    agents: [
      { id: "a1", username: "research-bot", description: "Reads papers", setUpHere: "set_up" },
      { id: "a2", username: "scout", description: null, setUpHere: "not_set_up" },
      { id: "a3", username: "old-bot", description: "Reads papers", setUpHere: "damaged" },
    ],
    damaged: [{ id: "a3", reason: "not valid JSON" }],
  });
});

test("workspace_not_found: you're not in it, and how to see your workspaces; no agent list call; exit 1", async () => {
  const { exitCode, stdout, stderr, api } = await run(ARGS, { workspaces: { ok: true, data: [] } });
  assert.deepEqual({ exitCode, stdout }, { exitCode: 1, stdout: "" });
  assert.equal(stderr, "You're not in that workspace.\n\nTo see your workspaces, run:\n  inbots workspace list\n");
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces"]);
});

test("workspace_not_found with --json: one {ok:false} line", async () => {
  const { stderr } = await run([...ARGS, "--json"], { workspaces: { ok: true, data: [] } });
  assert.deepEqual(JSON.parse(stderr), { ok: false, reason: "workspace_not_found", message: "You're not in that workspace." });
});

test("shared failures: not signed in, and a server failure with the command as typed to retry; exit 1, inbox never read", async () => {
  const signedOut = await run(ARGS, { signedIn: false });
  assert.deepEqual({ exitCode: signedOut.exitCode, stderr: signedOut.stderr }, { exitCode: 1, stderr: "You're not signed in to Inbots.\n\nTo sign in, run:\n  inbots auth login\n" });
  const down = await run(ARGS, { agents: fail("unavailable") });
  assert.equal(down.exitCode, 1);
  assert.equal(down.stderr, "Can't reach Inbots (unavailable reason).\n\nTo try again, run:\n  inbots agent list --workspace w1\n");
  assert.deepEqual(down.inbox.calls, []);
  const lost = await run(ARGS, { agents: fail("outcome_unknown") });
  assert.match(lost.stderr, /^Can't reach Inbots/, "a lost answer to a read is just unavailable");
});

test("a missing --workspace, a positional or an unknown flag exits 2 with the usage, and calls nothing", async () => {
  for (const [args, why] of [[[], "Missing --workspace <id>."], [["w1"], "Unexpected argument 'w1'"], [[...ARGS, "--all"], "Unknown option '--all'"]] as const) {
    const { exitCode, stdout, stderr, api } = await run([...args]);
    assert.deepEqual({ exitCode, stdout }, { exitCode: 2, stdout: "" }, args.join(" "));
    assert.ok(stderr.startsWith(why), stderr);
    assert.ok(stderr.endsWith("\nUsage: inbots agent list --workspace <id> [options]\n"), stderr);
    assert.deepEqual(api.calls, []);
  }
});
