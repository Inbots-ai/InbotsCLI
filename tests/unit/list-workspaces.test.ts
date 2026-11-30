import assert from "node:assert/strict";
import { test } from "node:test";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../src/core/stored-cli-sign-in.ts";
import { listWorkspaces } from "../../src/core/workspace/list-workspaces.ts";
import type { Workspace } from "../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const STORED = encodeCliSignIn({ token: TOKEN, user: { id: "u1", username: "ada", email: "ada@example.com" } });
const WORKSPACES: Workspace[] = [
  { id: "w1", name: "ada's workspace", role: "owner" },
  { id: "w2", name: "Research", role: "member" },
];

function setUp(script: InbotsApiScript, stored: Record<string, string> = { [CLI_SIGN_IN_SECRET_NAME]: STORED }) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(stored);
  const debug = fakeDebugLog();
  return { api, secrets, debug, run: () => listWorkspaces({ api, secrets, debug: debug.log }, new AbortController().signal) };
}

test("signed in: lists the workspaces in the server's order with the stored token, and only reads secrets", async () => {
  const { api, secrets, debug, run } = setUp({ listWorkspaces: [{ ok: true, data: WORKSPACES }] });
  assert.deepEqual(await run(), { status: "listed", workspaces: WORKSPACES });
  assert.deepEqual(api.calls, [{ method: "listWorkspaces", argument: TOKEN }]);
  assert.deepEqual(secrets.calls.map(({ method }) => method), ["read"]);
  assert.deepEqual(debug.events, [{ event: "workspace.listed", fields: { count: 2 } }]);
  debug.assertNoSecrets([TOKEN]);
});

test("not signed in, or an unreadable sign-in, never calls the server", async () => {
  const nobody = setUp({}, {});
  assert.deepEqual(await nobody.run(), { status: "not_signed_in" });
  assert.deepEqual(nobody.api.calls, []);

  const garbage = setUp({}, { [CLI_SIGN_IN_SECRET_NAME]: "not json" });
  assert.deepEqual(await garbage.run(), { status: "sign_in_unreadable", reason: "the stored value isn't a sign-in this CLI wrote" });
  assert.deepEqual(garbage.api.calls, []);

  const refused = setUp({});
  refused.secrets.fail.read = new Error("the system keychain refused");
  assert.deepEqual(await refused.run(), { status: "sign_in_unreadable", reason: "the system keychain refused" });
  assert.deepEqual(refused.api.calls, []);
});

test("an API failure is returned as failed, unchanged, and nothing is removed or written", async () => {
  for (const failure of [
    { type: "sign_in_invalid", reason: "HTTP 401: This CLI token has expired" },
    { type: "unavailable", reason: "couldn't reach www.inbots.co (ECONNREFUSED)" },
  ] as const) {
    const { secrets, debug, run } = setUp({ listWorkspaces: [{ ok: false, failure }] });
    assert.deepEqual(await run(), { status: "failed", failure });
    assert.deepEqual(secrets.calls.map(({ method }) => method), ["read"]);
    debug.assertNoSecrets([TOKEN]);
  }
});
