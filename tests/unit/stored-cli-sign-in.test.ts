import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCliSignIn, encodeCliSignIn } from "../../src/core/auth/stored-cli-sign-in.ts";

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
