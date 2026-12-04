import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createAgentCreateCommand } from "../../../../../src/adapters/driving/cli/commands/agent/agent-create-command.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../../../../src/core/stored-cli-sign-in.ts";
import type { AgentCreation, ApiFailure, ApiResult, Workspace } from "../../../../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../../../../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const API_KEY = "inb_agent_key_0123456789abcdef";
const WORKSPACE = "cmx2a7k3q0001jd6j8f2w9xyz";
const ARGS = ["--name", "research-bot", "--workspace", WORKSPACE];
const AGENT = { id: "cmx9f", username: "research-bot", description: null, apiKey: API_KEY };

const created: ApiResult<AgentCreation> = { ok: true, data: { status: "created", agent: AGENT } };
const domain = (status: "invalid" | "workspace_not_found" | "name_taken", message: string): ApiResult<AgentCreation> => ({
  ok: true,
  data: { status, message },
});
const fail = (type: ApiFailure["type"], reason = `${type} reason`): ApiResult<never> => ({ ok: false, failure: { type, reason } });

type SetUp = { answers?: ScriptedAnswer<AgentCreation>[]; workspaces?: ScriptedAnswer<Workspace[]>; stored?: string | null; signal?: AbortSignal };

const IN_WORKSPACE: ScriptedAnswer<Workspace[]> = { ok: true, data: [{ id: WORKSPACE, name: "Research", role: "owner" }] };

/** Runs the command once; checks no key or token reached stderr or the debug log, and nothing was stored. */
async function run(args: string[], { answers = [], workspaces = IN_WORKSPACE, stored = encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "ada", email: "ada@example.com" } }), signal = new AbortController().signal }: SetUp = {}) {
  const api = fakeInbotsApi({ listWorkspaces: [workspaces], createAgent: answers });
  const secrets = fakeSecretStore(stored === null ? {} : { [CLI_SIGN_IN_SECRET_NAME]: stored });
  const debug = fakeDebugLog();
  const out: string[] = [];
  const err: string[] = [];
  const command = createAgentCreateCommand({ ports: () => ({ api, secrets, debug: debug.log }) });
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const exitCode = await runCommand(command, args, io, signal);

  const stdout = out.join("");
  const stderr = err.join("");
  debug.assertNoSecrets([API_KEY, TOKEN]);
  for (const secret of [API_KEY, TOKEN]) assert.ok(!stderr.includes(secret), "a secret reached stderr");
  assert.ok(!stdout.includes(TOKEN), "the CLI token reached stdout");
  assert.ok(secrets.calls.every((call) => call.method === "read"), `secret store calls: ${JSON.stringify(secrets.calls)}`);
  return { exitCode, stdout, stderr, api };
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

test("created: the key alone on stdout, once, and the shown-once note on stderr; exit 0", async () => {
  const { exitCode, stdout, stderr, api } = await run([...ARGS, "--description", "Reads papers"], { answers: [created] });
  assert.equal(exitCode, 0);
  assert.equal(stdout, `${API_KEY}\n`);
  assert.equal(
    stderr,
    "Created research-bot in Research.\nCopy this key now. Inbots shows it only once.\n\nTo receive its messages on this machine, run:\n  inbots agent setup --agent cmx9f\n",
  );
  assert.deepEqual(api.calls.slice(1), [
    { method: "createAgent", argument: JSON.stringify({ workspaceId: WORKSPACE, username: "research-bot", description: "Reads papers" }) },
  ]);
});

test("created with --json: one line of the CLI's fixed shape on stdout, the key once, nothing on stderr", async () => {
  const { exitCode, stdout, stderr } = await run([...ARGS, "--json"], { answers: [created] });
  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
  assert.equal(occurrences(stdout, API_KEY), 1);
  assert.equal(stdout.split("\n").length, 2, "one line and its newline");
  assert.deepEqual(JSON.parse(stdout), {
    agent: { id: "cmx9f", username: "research-bot", description: null, workspace: { id: WORKSPACE, name: "Research" } },
    apiKey: API_KEY,
  });
});

test("without --description the request sends none", async () => {
  const { api } = await run(ARGS, { answers: [created] });
  assert.deepEqual(api.calls[1]?.argument, JSON.stringify({ workspaceId: WORKSPACE, username: "research-bot" }));
});

// Every failure row of the page's error table: text, --json reason and exit code.
const FAILURES: { row: string; setUp: SetUp; text: string; reason: string; exitCode: number }[] = [
  {
    row: "not signed in",
    setUp: { stored: null },
    text: "You're not signed in to Inbots.\n\nTo sign in, run:\n  inbots auth login\n",
    reason: "not_signed_in",
    exitCode: 1,
  },
  {
    row: "the stored sign-in can't be read",
    setUp: { stored: "not json" },
    text: "Can't read your Inbots sign-in (the stored value isn't a sign-in this CLI wrote).\n\nTo sign in again, run:\n  inbots auth login\n",
    reason: "sign_in_unreadable",
    exitCode: 1,
  },
  {
    row: "sign-in expired or revoked (401)",
    setUp: { answers: [fail("sign_in_invalid")] },
    text: "Your Inbots sign-in has expired or was revoked.\n\nTo sign in again, run:\n  inbots auth login\n",
    reason: "sign_in_invalid",
    exitCode: 1,
  },
  {
    row: "a workspace you're not in, found before the create",
    setUp: { workspaces: { ok: true, data: [] }, answers: [created] },
    text: "You're not in that workspace.\n\nTo see your workspaces, run:\n  inbots workspace list\n",
    reason: "workspace_not_found",
    exitCode: 1,
  },
  {
    row: "a workspace the server says you're not in (404)",
    setUp: { answers: [domain("workspace_not_found", "Workspace not found")] },
    text: "You're not in that workspace.\n\nTo see your workspaces, run:\n  inbots workspace list\n",
    reason: "workspace_not_found",
    exitCode: 1,
  },
  {
    row: "name already taken (409)",
    setUp: { answers: [domain("name_taken", "Username already taken")] },
    text: "An agent named research-bot already exists there. Pick another name.\n",
    reason: "name_taken",
    exitCode: 1,
  },
  {
    row: "bad name, long description or a full workspace (400): the server's message as is",
    setUp: { answers: [domain("invalid", "A workspace can have 25 agents. Archive one to add another.")] },
    text: "A workspace can have 25 agents. Archive one to add another.\n",
    reason: "invalid",
    exitCode: 1,
  },
  {
    row: "the request went out but no answer came back",
    setUp: { answers: [fail("outcome_unknown", "didn't answer within 10 s")] },
    text: "Inbots may have created research-bot, but its key didn't arrive. Check the dashboard: if it's there, archive it and use another name.\n",
    reason: "outcome_unknown",
    exitCode: 1,
  },
  {
    row: "Ctrl-C after the request went out",
    setUp: { answers: [fail("outcome_unknown", "cancelled")] },
    text: "Inbots may have created research-bot, but its key didn't arrive. Check the dashboard: if it's there, archive it and use another name.\n",
    reason: "outcome_unknown",
    exitCode: 130,
  },
  {
    row: "Inbots unreachable before anything was sent",
    setUp: { answers: [fail("unavailable", "couldn't reach www.inbots.co (ECONNREFUSED)")] },
    text: `Can't reach Inbots (couldn't reach www.inbots.co (ECONNREFUSED)). No agent was created.\n\nTo try again, run:\n  inbots agent create --name research-bot --workspace ${WORKSPACE}\n`,
    reason: "unavailable",
    exitCode: 1,
  },
  {
    row: "any other 4xx",
    setUp: { answers: [fail("rejected", "HTTP 403: Forbidden")] },
    text: `Inbots turned down the request (HTTP 403: Forbidden). No agent was created.\n\nTo try again, run:\n  inbots agent create --name research-bot --workspace ${WORKSPACE}\n`,
    reason: "rejected",
    exitCode: 1,
  },
  {
    row: "an answer this CLI doesn't understand",
    setUp: { answers: [fail("malformed", "data.apiKey missing")] },
    text: "Inbots sent an answer this CLI doesn't understand (data.apiKey missing). The CLI may be out of date. Update it, then try again.\n",
    reason: "malformed",
    exitCode: 1,
  },
];

for (const { row, setUp, text, reason, exitCode } of FAILURES) {
  test(`${row}: its text on stderr, nothing on stdout, exit ${exitCode}`, async () => {
    const result = await run(ARGS, setUp);
    assert.deepEqual({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }, { exitCode, stdout: "", stderr: text });
  });

  test(`${row}, with --json: one {ok:false, reason:"${reason}"} line on stderr, exit ${exitCode}`, async () => {
    const result = await run([...ARGS, "--json"], setUp);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.stdout, "");
    const lines = result.stderr.trimEnd().split("\n");
    assert.equal(lines.length, 1, result.stderr);
    const parsed = JSON.parse(lines[0] ?? "");
    assert.deepEqual({ ok: parsed.ok, reason: parsed.reason, messageIsText: typeof parsed.message === "string" && parsed.message.length > 0 }, {
      ok: false,
      reason,
      messageIsText: true,
    });
  });
}

test("--json's message is the headline the text shows: our words for name_taken, the server's for invalid", async () => {
  const { stderr } = await run([...ARGS, "--json"], { answers: [domain("name_taken", "Username already taken")] });
  assert.deepEqual(JSON.parse(stderr), { ok: false, reason: "name_taken", message: "An agent named research-bot already exists there. Pick another name." });
  const invalid = await run([...ARGS, "--json"], { answers: [domain("invalid", "Name too long")] });
  assert.deepEqual(JSON.parse(invalid.stderr), { ok: false, reason: "invalid", message: "Name too long" });
});

test("the retry line single-quotes odd arguments, so a copied $ or backtick stays literal", async () => {
  const { stderr } = await run([...ARGS, "--description", "costs $5, it's `cheap`"], { answers: [fail("rejected", "HTTP 403: Forbidden")] });
  assert.ok(stderr.endsWith(`  inbots agent create --name research-bot --workspace ${WORKSPACE} --description 'costs $5, it'\\''s \`cheap\`'\n`), stderr);
});

test("a missing --name, a missing --workspace, a positional name or an unknown flag prints why and the usage, sends nothing and exits 2", async () => {
  const cases: [string[], string][] = [
    [["--workspace", WORKSPACE], "Missing --name <name>."],
    [["--name", "research-bot"], "Missing --workspace <id>. Run 'inbots workspace list' to see your workspace ids."],
    [["research-bot", "--workspace", WORKSPACE], "Unexpected argument 'research-bot'."],
    [[...ARGS, "--colour"], "Unknown option '--colour'"],
  ];
  for (const [args, why] of cases) {
    const { exitCode, stdout, stderr, api } = await run(args);
    assert.equal(exitCode, 2, args.join(" "));
    assert.equal(stdout, "");
    assert.ok(stderr.startsWith(why), stderr);
    assert.ok(stderr.endsWith("\n\nUsage: inbots agent create --name <name> --workspace <id> [options]\n"), stderr);
    assert.deepEqual(api.calls, []);
  }
});

test("Ctrl-C before the request goes out ends with Cancelled. and 130, and sends nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const { exitCode, stderr, api } = await run(ARGS, { answers: [created], signal: controller.signal });
  assert.deepEqual({ exitCode, stderr }, { exitCode: 130, stderr: "Cancelled.\n" });
  assert.deepEqual(api.calls, []);
});
