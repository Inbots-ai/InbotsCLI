import assert from "node:assert/strict";
import { test } from "node:test";
import { hookUrl } from "../../src/core/listener-address.ts";
import { signingSecretName } from "../../src/core/signing-secret-name.ts";

test("hookUrl appends /hooks/<id> once, whether or not the listener URL ends in a slash", () => {
  assert.equal(hookUrl("https://abc.ngrok.app", "a1"), "https://abc.ngrok.app/hooks/a1");
  assert.equal(hookUrl("https://abc.ngrok.app//", "a1"), "https://abc.ngrok.app/hooks/a1");
});

test("signingSecretName is agent:<id>:webhook, so it can never be cli-sign-in", () => {
  assert.equal(signingSecretName("a1"), "agent:a1:webhook");
});
