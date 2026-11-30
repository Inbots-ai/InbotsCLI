import { test } from "node:test";
import assert from "node:assert/strict";
import { runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { logoutOutcomeText } from "../../../../../src/adapters/driving/cli/commands/auth/auth-command-messages.ts";
import { createAuthLogoutCommand } from "../../../../../src/adapters/driving/cli/commands/auth/logout-command.ts";
import type { LogoutOutcome } from "../../../../../src/core/auth/logout.ts";
import type { SecretLocation } from "../../../../../src/ports/secret-store.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../../../../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const STORED = JSON.stringify({ token: TOKEN, user: { id: "u1", username: "harmit", email: "harmit@example.com" } });
const KEYCHAIN: SecretLocation = { type: "keychain" };
const FILE: SecretLocation = { type: "file", path: "/home/u/.inbots/credentials.json" };

function setUp(script: InbotsApiScript, stored?: string) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(stored === undefined ? {} : { "cli-sign-in": stored });
  const debug = fakeDebugLog();
  const command = createAuthLogoutCommand({ ports: () => ({ api, secrets, debug: debug.log }) });
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const run = (args: string[] = []) => runCommand(command, args, io, new AbortController().signal);
  return { run, out, err, debug };
}

const SIGNED_OUT = "Signed out on this machine. Your agents keep working: they use their own keys, not this sign-in.\n";

// Every row of the page's Messages table for logout.
const LOGOUT_TEXTS: [string, LogoutOutcome, string][] = [
  ["not_signed_in", { status: "not_signed_in" }, "Not signed in on this machine.\n"],
  ["signed_out", { status: "signed_out", tokenWasAlreadyInvalid: false, removedFrom: KEYCHAIN }, SIGNED_OUT],
  [
    "signed_out, already invalid, from the file",
    { status: "signed_out", tokenWasAlreadyInvalid: true, removedFrom: FILE },
    `${SIGNED_OUT}The token had already expired or been revoked.\nRemoved it from /home/u/.inbots/credentials.json.\n`,
  ],
  [
    "removed_unreadable",
    { status: "removed_unreadable", removedFrom: KEYCHAIN },
    "Removed a sign-in this CLI couldn't read. If it was still valid, it stops working 90 days after its last use.\n",
  ],
  [
    "read_stored_sign_in",
    { status: "failed", failure: { step: "read_stored_sign_in", reason: "the system keychain refused" } },
    "Can't read your saved sign-in (the system keychain refused). Nothing was changed.\n\nFix that, then run:\n  inbots auth logout\n",
  ],
  [
    "revoke: unavailable",
    { status: "failed", failure: { step: "revoke_cli_token", apiFailure: { type: "unavailable", reason: "connection refused" } } },
    "Can't reach Inbots to revoke your sign-in (connection refused). Nothing was removed.\n\nWhen you're back online, run:\n  inbots auth logout\n",
  ],
  [
    "revoke: rejected",
    { status: "failed", failure: { step: "revoke_cli_token", apiFailure: { type: "rejected", reason: "HTTP 403: no" } } },
    "Inbots turned down the revoke (HTTP 403: no). Nothing was removed.\n\nTo try again, run:\n  inbots auth logout\n",
  ],
  [
    "revoke: malformed",
    { status: "failed", failure: { step: "revoke_cli_token", apiFailure: { type: "malformed", reason: "odd body" } } },
    "Inbots sent an answer this CLI doesn't understand (odd body). The CLI may be out of date.\n\nTo update it, run:\n  npm install -g inbots\n",
  ],
  [
    "remove_sign_in, revoked",
    { status: "failed", failure: { step: "remove_sign_in", reason: "permission denied", tokenRevoked: true } },
    "Revoked your sign-in, but couldn't remove it from this machine (permission denied). It no longer works.\n\nFix that, then run:\n  inbots auth logout\n",
  ],
  [
    "remove_sign_in, unreadable",
    { status: "failed", failure: { step: "remove_sign_in", reason: "permission denied", tokenRevoked: false } },
    "Couldn't remove a sign-in this CLI couldn't read (permission denied).\n\nFix that, then run:\n  inbots auth logout\n",
  ],
];

test("each outcome prints exactly its text from Messages on stderr, exits with its code, and prints nothing on stdout", async () => {
  for (const [row, outcome, text] of LOGOUT_TEXTS) assert.equal(logoutOutcomeText(outcome), text, row);

  const signedOut = setUp({ revokeCliToken: [{ ok: true, data: { status: "revoked" } }] }, STORED);
  assert.equal(await signedOut.run(), 0);
  assert.deepEqual(signedOut.out, []);
  assert.equal(signedOut.err.join(""), SIGNED_OUT);

  const offline = setUp({ revokeCliToken: [{ ok: false, failure: { type: "unavailable", reason: "connection refused" } }] }, STORED);
  assert.equal(await offline.run(), 1);
  assert.deepEqual(offline.out, []);

  const nobody = setUp({});
  assert.equal(await nobody.run(), 0);
});

test("an unknown flag or a positional argument exits 2 with the usage line", async () => {
  for (const args of [["--force"], ["now"]]) {
    const { run, err } = setUp({});
    assert.equal(await run(args), 2, args.join(" "));
    assert.ok(err.join("").endsWith("\nUsage: inbots auth logout\n"), err.join(""));
  }
});

test("the token never appears in any output", async () => {
  const { run, out, err, debug } = setUp({ revokeCliToken: [{ ok: false, failure: { type: "rejected", reason: "HTTP 403: no" } }] }, STORED);
  await run();
  assert.ok(![...out, ...err].join("").includes(TOKEN), "the token was printed");
  debug.assertNoSecrets([TOKEN]);
});
