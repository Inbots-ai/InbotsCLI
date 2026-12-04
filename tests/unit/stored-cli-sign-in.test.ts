import assert from "node:assert/strict";
import { test } from "node:test";
import { CLI_SIGN_IN_SECRET_NAME, decodeCliSignIn, encodeCliSignIn, readCliSignIn } from "../../src/core/stored-cli-sign-in.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const signal = () => new AbortController().signal;

const SIGN_IN = { token: "inb_cli_secret", user: { id: "u1", username: "ada", email: "ada@example.com" } };

test("encode then decode returns the same sign-in", () => {
  assert.deepEqual(decodeCliSignIn(encodeCliSignIn(SIGN_IN)), SIGN_IN);
});

test("invalid JSON, a missing field, a wrong type or an empty token decodes to undefined", () => {
  for (const secret of [
    "not json",
    "null",
    "[]",
    JSON.stringify({ user: SIGN_IN.user }),
    JSON.stringify({ token: "t" }),
    JSON.stringify({ token: "t", user: { id: "u1", username: "ada" } }),
    JSON.stringify({ token: 42, user: SIGN_IN.user }),
    JSON.stringify({ token: "", user: SIGN_IN.user }),
    JSON.stringify({ token: "t", user: { ...SIGN_IN.user, email: null } }),
  ]) {
    assert.equal(decodeCliSignIn(secret), undefined, secret);
  }
});

test("readCliSignIn: signed_in with the decoded sign-in, not_signed_in when nothing is stored, and only reads", async () => {
  const stored = fakeSecretStore({ [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn(SIGN_IN) });
  assert.deepEqual(await readCliSignIn(stored, signal()), { status: "signed_in", signIn: SIGN_IN });
  assert.deepEqual(stored.calls, [{ method: "read", name: CLI_SIGN_IN_SECRET_NAME }]);
  assert.deepEqual(await readCliSignIn(fakeSecretStore(), signal()), { status: "not_signed_in" });
});

test("readCliSignIn: a read that throws, or a value this CLI didn't write, is unreadable with its reason", async () => {
  const refusing = fakeSecretStore();
  refusing.fail.read = new Error("the system keychain refused");
  assert.deepEqual(await readCliSignIn(refusing, signal()), { status: "unreadable", reason: "the system keychain refused" });
  const garbage = fakeSecretStore({ [CLI_SIGN_IN_SECRET_NAME]: "not json" });
  assert.deepEqual(await readCliSignIn(garbage, signal()), {
    status: "unreadable",
    reason: "the stored value isn't a sign-in this CLI wrote",
  });
});

test("readCliSignIn: Ctrl-C rejects with AbortError instead of reporting unreadable", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readCliSignIn(fakeSecretStore(), controller.signal), { name: "AbortError" });
});
