import assert from "node:assert/strict";
import { test } from "node:test";
import { logout, type LogoutOutcome } from "../../src/core/auth/logout.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../src/core/auth/stored-cli-sign-in.ts";
import type { ApiFailure, ApiResult, CliTokenRevocation } from "../../src/ports/inbots-api.ts";
import type { SecretLocation } from "../../src/ports/secret-store.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi } from "../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const SIGN_IN = { token: "inb_cli_secret", user: { id: "u1", username: "ada", email: "ada@example.com" } };
const IN_FILE: SecretLocation = { type: "file", path: "/home/ada/.inbots/credentials.json" };

const ok = (status: CliTokenRevocation["status"]): ApiResult<CliTokenRevocation> => ({ ok: true, data: { status } });
const fail = (type: ApiFailure["type"]): ApiResult<never> => ({ ok: false, failure: { type, reason: `${type} reason` } });

function setUp(revokeCliToken: ApiResult<CliTokenRevocation>[], stored?: string, signal = new AbortController().signal) {
  const api = fakeInbotsApi({ revokeCliToken });
  const secrets = fakeSecretStore(stored === undefined ? {} : { [CLI_SIGN_IN_SECRET_NAME]: stored }, IN_FILE);
  const debug = fakeDebugLog();
  const run = async (): Promise<LogoutOutcome> => {
    try {
      return await logout({ api, secrets, debug: debug.log }, signal);
    } finally {
      debug.assertNoSecrets([SIGN_IN.token, SIGN_IN.user.email]);
    }
  };
  return { api, secrets, debug, run };
}

const isStored = (secrets: ReturnType<typeof fakeSecretStore>) => secrets.secrets.has(CLI_SIGN_IN_SECRET_NAME);

test("nothing stored returns not_signed_in, with no API call", async () => {
  const { api, run } = setUp([]);
  assert.deepEqual(await run(), { status: "not_signed_in" });
  assert.deepEqual(api.calls, []);
});

test("revoked removes the sign-in and returns signed_out with where it was", async () => {
  const { api, secrets, debug, run } = setUp([ok("revoked")], encodeCliSignIn(SIGN_IN));
  assert.deepEqual(await run(), { status: "signed_out", tokenWasAlreadyInvalid: false, removedFrom: IN_FILE });
  assert.deepEqual(api.calls, [{ method: "revokeCliToken", argument: SIGN_IN.token }]);
  assert.equal(isStored(secrets), false);
  assert.deepEqual(debug.events, [
    { event: "logout.revoke", fields: { result: "revoked" } },
    { event: "logout.remove", fields: { result: "ok" } },
  ]);
});

test("already_invalid removes it and sets tokenWasAlreadyInvalid", async () => {
  const { secrets, run } = setUp([ok("already_invalid")], encodeCliSignIn(SIGN_IN));
  assert.deepEqual(await run(), { status: "signed_out", tokenWasAlreadyInvalid: true, removedFrom: IN_FILE });
  assert.equal(isStored(secrets), false);
});

test("an unavailable, rejected or malformed revoke stops at revoke_cli_token and removes nothing", async () => {
  for (const type of ["unavailable", "rejected", "malformed"] as const) {
    const { secrets, run } = setUp([fail(type)], encodeCliSignIn(SIGN_IN));
    assert.deepEqual(await run(), { status: "failed", failure: { step: "revoke_cli_token", apiFailure: { type, reason: `${type} reason` } } });
    assert.equal(isStored(secrets), true, type);
    assert.ok(!secrets.calls.some((call) => call.method === "remove"), type);
  }
});

test("a remove failure after a revoke stops at remove_sign_in", async () => {
  const { api, secrets, run } = setUp([ok("revoked")], encodeCliSignIn(SIGN_IN));
  secrets.fail.remove = new Error("couldn't write ~/.inbots/credentials.json (permission denied)");
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "remove_sign_in", reason: "couldn't write ~/.inbots/credentials.json (permission denied)", tokenRevoked: true },
  });
  assert.equal(api.calls.length, 1);
});

test("an unreadable sign-in is removed without calling the server", async () => {
  const { api, secrets, run } = setUp([], "{not json");
  assert.deepEqual(await run(), { status: "removed_unreadable", removedFrom: IN_FILE });
  assert.deepEqual(api.calls, []);
  assert.equal(isStored(secrets), false);
});

test("a read failure stops at read_stored_sign_in", async () => {
  const { api, secrets, run } = setUp([]);
  secrets.fail.read = new Error("the system keychain didn't answer within 60 s");
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "read_stored_sign_in", reason: "the system keychain didn't answer within 60 s" },
  });
  assert.deepEqual(api.calls, []);
});

test("Ctrl-C during the read rejects with AbortError and removes nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const { api, secrets, run } = setUp([], encodeCliSignIn(SIGN_IN), controller.signal);
  await assert.rejects(run(), { name: "AbortError" });
  assert.deepEqual(api.calls, []);
  assert.equal(isStored(secrets), true);
});

test("an unreadable sign-in whose remove fails stops at remove_sign_in, with tokenRevoked false", async () => {
  const { api, secrets, run } = setUp([], "{not json");
  secrets.fail.remove = new Error("couldn't write ~/.inbots/credentials.json (permission denied)");
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "remove_sign_in", reason: "couldn't write ~/.inbots/credentials.json (permission denied)", tokenRevoked: false },
  });
  assert.deepEqual(api.calls, []);
});
