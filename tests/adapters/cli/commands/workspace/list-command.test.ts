import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatch, runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createWorkspaceListCommand, workspaceTable } from "../../../../../src/adapters/driving/cli/commands/workspace/list-command.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../../../../src/core/stored-cli-sign-in.ts";
import type { ApiFailure, Workspace } from "../../../../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../../../../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const STORED = encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "harmit", email: "harmit@example.com" } });
const WORKSPACES: Workspace[] = [
  { id: "cmx2ufps10082jd6jnhmt4205", name: "harmit's workspace", role: "owner" },
  { id: "cmx2abcd0001jd6jaaaa0000", name: "Research", role: "member" },
];

function setUp(script: InbotsApiScript, stored: Record<string, string> = { [CLI_SIGN_IN_SECRET_NAME]: STORED }) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(stored);
  const debug = fakeDebugLog();
  const command = createWorkspaceListCommand({ ports: () => ({ api, secrets, debug: debug.log }) });
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const run = async (args: string[] = []) => {
    const code = await runCommand(command, args, io, new AbortController().signal);
    return { code, out: out.join(""), err: err.join("") };
  };
  return { run, api, secrets, debug };
}

const listed = (workspaces: Workspace[]): InbotsApiScript => ({ listWorkspaces: [{ ok: true, data: workspaces }] });
const failing = (failure: ApiFailure): InbotsApiScript => ({ listWorkspaces: [{ ok: false, failure }] });

test("prints an aligned NAME / ID / ROLE table on stdout in the server's order, with 3 spaces between columns", async () => {
  const { run, secrets, debug } = setUp(listed(WORKSPACES));
  assert.deepEqual(await run(), {
    code: 0,
    out:
      "NAME                 ID                          ROLE\n" +
      "harmit's workspace   cmx2ufps10082jd6jnhmt4205   owner\n" +
      "Research             cmx2abcd0001jd6jaaaa0000    member\n",
    err: "",
  });
  assert.deepEqual(secrets.calls.map(({ method }) => method), ["read"], "nothing is written or removed");
  debug.assertNoSecrets([TOKEN]);
});

test("never cuts a cell: a long name or id widens its column instead", () => {
  const long = { id: `cmx${"9".repeat(60)}`, name: "n".repeat(80), role: "member" as const };
  const lines = workspaceTable([long]).split("\n");
  assert.equal(lines[1], `${long.name}   ${long.id}   member`);
});

test("escapes control characters in a name as \\uXXXX, so a newline or terminal escape can't break the table", () => {
  const table = workspaceTable([{ id: "w1", name: "evil\nname\u001b[31m​", role: "owner" }]);
  const escaped = "evil\\u000aname\\u001b[31m\\u200b";
  assert.equal(table, `${"NAME".padEnd(escaped.length)}   ID   ROLE\n${escaped}   w1   owner\n`);
  assert.equal(table.split("\n").length, 3, "one header, one row, and the final newline");
});

test("--json prints a bare array of id, name and role, indented by 2, and nothing on stderr", async () => {
  const { run } = setUp(listed(WORKSPACES));
  const { code, out, err } = await run(["--json"]);
  assert.equal(code, 0);
  assert.equal(err, "");
  assert.equal(out, `${JSON.stringify(WORKSPACES, null, 2)}\n`);
});

test("an empty list exits 0 with nothing on stdout and a note on stderr; with --json it prints []", async () => {
  assert.deepEqual(await setUp(listed([])).run(), {
    code: 0,
    out: "",
    err: "You're not in any workspace. Create one in the Inbots dashboard.\n",
  });
  assert.deepEqual(await setUp(listed([])).run(["--json"]), { code: 0, out: "[]\n", err: "" });
});

// The page's error table, for workspace list: [row, setUp args, text, --json reason].
const LOGIN_NEXT = "\n\nTo sign in again, run:\n  inbots auth login\n";
const RETRY_NEXT = "\n\nTo try again, run:\n  inbots workspace list\n";
const ERROR_ROWS: [string, () => ReturnType<typeof setUp>, string, string][] = [
  ["not signed in", () => setUp({}, {}), "You're not signed in to Inbots.\n\nTo sign in, run:\n  inbots auth login\n", "not_signed_in"],
  [
    "stored sign-in unreadable",
    () => setUp({}, { [CLI_SIGN_IN_SECRET_NAME]: "not json" }),
    `Can't read your Inbots sign-in (the stored value isn't a sign-in this CLI wrote).${LOGIN_NEXT}`,
    "sign_in_unreadable",
  ],
  [
    "401",
    () => setUp(failing({ type: "sign_in_invalid", reason: "HTTP 401: This CLI token has expired" })),
    `Your Inbots sign-in has expired or was revoked.${LOGIN_NEXT}`,
    "sign_in_invalid",
  ],
  [
    "offline or 5xx",
    () => setUp(failing({ type: "unavailable", reason: "couldn't reach www.inbots.co (ECONNREFUSED)" })),
    `Can't reach Inbots (couldn't reach www.inbots.co (ECONNREFUSED)).${RETRY_NEXT}`,
    "unavailable",
  ],
  [
    "another rejection",
    () => setUp(failing({ type: "rejected", reason: "HTTP 403: Forbidden" })),
    `Inbots turned down the request (HTTP 403: Forbidden).${RETRY_NEXT}`,
    "rejected",
  ],
  [
    "malformed",
    () => setUp(failing({ type: "malformed", reason: "GET /api/workspaces answered HTTP 200 with a body outside the contract" })),
    "Inbots sent an answer this CLI doesn't understand (GET /api/workspaces answered HTTP 200 with a body outside the contract). The CLI may be out of date. Update it, then try again.\n",
    "malformed",
  ],
];

test("each error row prints its text on stderr, nothing on stdout, and exits 1", async () => {
  for (const [row, make, text] of ERROR_ROWS) {
    const { run, debug } = make();
    assert.deepEqual(await run(), { code: 1, out: "", err: text }, row);
    debug.assertNoSecrets([TOKEN]);
  }
});

test("with --json, each error row is one {ok:false, reason, message} line on stderr whose message is the headline", async () => {
  for (const [row, make, text, reason] of ERROR_ROWS) {
    const { code, out, err } = await make().run(["--json"]);
    assert.equal(code, 1, row);
    assert.equal(out, "", row);
    assert.equal(err, `${JSON.stringify({ ok: false, reason, message: text.split("\n")[0] })}\n`, row);
  }
});

test("not signed in, or an unreadable sign-in, never calls the server", async () => {
  for (const make of [() => setUp({}, {}), () => setUp({}, { [CLI_SIGN_IN_SECRET_NAME]: "not json" })]) {
    const { run, api } = make();
    await run();
    assert.deepEqual(api.calls, []);
  }
});

test("an unknown flag or a positional argument exits 2 with the usage line", async () => {
  for (const args of [["--all"], ["mine"]]) {
    const { code, err } = await setUp({}).run(args);
    assert.equal(code, 2, args.join(" "));
    assert.ok(err.endsWith("\nUsage: inbots workspace list [options]\n"), err);
  }
});

test("`inbots workspace list --help` prints the help and never builds the ports", async () => {
  let built = 0;
  const command = createWorkspaceListCommand({
    ports: () => {
      built++;
      throw new Error("ports built for --help");
    },
  });
  const out: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: () => {} };
  const code = await dispatch({ workspace: { summary: "See the workspaces you belong to", subcommands: { list: command } } }, ["workspace", "list", "--help"], io, new AbortController().signal, () => {});
  assert.equal(code, 0);
  assert.equal(built, 0);
  assert.equal(
    out.join(""),
    "List the workspaces you belong to\n\nUsage: inbots workspace list [options]\n\nOptions:\n  --json       Print the workspaces as JSON\n  -h, --help   Show this help\n\nExample:\n  inbots workspace list\n",
  );
});
