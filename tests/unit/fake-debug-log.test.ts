import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDebugLog } from "../support/fake-debug-log.ts";

test("assertNoSecrets fails on a secret holding a quote or backslash, which JSON escaping would hide", () => {
  for (const secret of ['tok"en', "tok\\en"]) {
    const debug = fakeDebugLog();
    debug.log("http.request", { reason: `got ${secret}` });
    assert.throws(() => debug.assertNoSecrets([secret]), /a secret appeared/);
  }
  const clean = fakeDebugLog();
  clean.log("http.request", { path: "/api/cli/device/token" });
  clean.assertNoSecrets(['tok"en']);
});
