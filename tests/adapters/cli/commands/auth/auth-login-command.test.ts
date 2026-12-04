import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, runCommand } from "../../../../../src/adapters/driving/cli/command-dispatch.ts";
import { createAuthLoginCommand } from "../../../../../src/adapters/driving/cli/commands/auth/auth-login-command.ts";
import { loginOutcomeText } from "../../../../../src/adapters/driving/cli/commands/auth/auth-command-messages.ts";
import type { LoginOutcome } from "../../../../../src/core/auth/login.ts";
import type { ApiFailure } from "../../../../../src/ports/inbots-api.ts";
import { createAuthLogoutCommand } from "../../../../../src/adapters/driving/cli/commands/auth/auth-logout-command.ts";
import { NO_DEBUG } from "../../../../../src/adapters/driven/stderr-debug-log.ts";
import { fakeDebugLog } from "../../../../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../../../../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../../../../support/fake-secret-store.ts";

const TOKEN = "inb_cli_secret-token-value";
const OLD_TOKEN = "inb_cli_old-token-value";
const DEVICE = { deviceCode: "dev-code-1", userCode: "WDJB-MJHT", verificationUri: "https://www.inbots.co/cli", intervalSeconds: 5, expiresInSeconds: 600 };
const USER = { id: "u1", username: "harmit", email: "harmit@example.com" };
const FILE = { type: "file", path: "/home/u/.inbots/credentials.json" } as const;

function setUp(script: InbotsApiScript, options: { stored?: string; canOpenBrowser?: boolean } = {}) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(options.stored === undefined ? {} : { "cli-sign-in": options.stored });
  const debug = fakeDebugLog();
  const opened: string[] = [];
  const command = createAuthLoginCommand({
    ports: () => ({ api, secrets, debug: debug.log }),
    hostname: () => "laptop",
    sleep: async () => {},
    canOpenBrowser: options.canOpenBrowser ?? true,
    openInBrowser: (url) => (opened.push(url), true),
  });
  const out: string[] = [];
  const err: string[] = [];
  const io = { writeOut: (text: string) => void out.push(text), writeErr: (text: string) => void err.push(text) };
  const run = (args: string[] = []) => runCommand(command, args, io, new AbortController().signal);
  return { run, out, err, opened, debug };
}

const approved: InbotsApiScript = {
  startDeviceLogin: [{ ok: true, data: DEVICE }],
  pollDeviceLogin: [{ ok: true, data: { status: "approved", signIn: { token: TOKEN, user: USER } } }],
};

const failure = (type: ApiFailure["type"], reason = "connection refused"): ApiFailure => ({ type, reason });

// Every row of the page's Messages table for login.
const LOGIN_TEXTS: [string, LoginOutcome, string][] = [
  ["signed_in, keychain", { status: "signed_in", email: USER.email, storedIn: { type: "keychain" } }, "Signed in as harmit@example.com.\n"],
  [
    "signed_in, file",
    { status: "signed_in", email: USER.email, storedIn: FILE },
    "Signed in as harmit@example.com.\nNo system keychain on this machine, so your sign-in is saved in\n/home/u/.inbots/credentials.json, readable only by your user.\n",
  ],
  [
    "signed_in, replaced",
    { status: "signed_in", email: USER.email, storedIn: { type: "keychain" }, replaced: { email: "old@example.com", tokenRevoked: true } },
    "Signed in as harmit@example.com.\nReplaced the earlier sign-in as old@example.com.\n",
  ],
  [
    "signed_in, replaced, not revoked",
    { status: "signed_in", email: USER.email, storedIn: { type: "keychain" }, replaced: { email: "old@example.com", tokenRevoked: false } },
    "Signed in as harmit@example.com.\nReplaced the earlier sign-in as old@example.com, but couldn't revoke its token. Unused, it stops working 90 days after its last use.\n",
  ],
  [
    "read_stored_sign_in",
    { status: "failed", failure: { step: "read_stored_sign_in", reason: "the system keychain refused" } },
    "Can't read your saved sign-in (the system keychain refused). Nothing was sent to Inbots.\n\nFix that, then run:\n  inbots auth login\n",
  ],
  [
    "start: unavailable",
    { status: "failed", failure: { step: "start_device_login", apiFailure: failure("unavailable") } },
    "Can't reach Inbots to start the sign-in (connection refused).\n\nCheck your connection, then run:\n  inbots auth login\n",
  ],
  [
    "start: rejected",
    { status: "failed", failure: { step: "start_device_login", apiFailure: failure("rejected", "HTTP 400: bad machineName") } },
    "Inbots turned down the sign-in (HTTP 400: bad machineName).\n\nTo start again, run:\n  inbots auth login\n",
  ],
  [
    "poll: rejected",
    { status: "failed", failure: { step: "poll_device_login", apiFailure: failure("rejected", "HTTP 400: nope") } },
    "Inbots turned down the sign-in (HTTP 400: nope).\n\nTo start again, run:\n  inbots auth login\n",
  ],
  [
    "any step: malformed",
    { status: "failed", failure: { step: "poll_device_login", apiFailure: failure("malformed", "odd body") } },
    "Inbots sent an answer this CLI doesn't understand (odd body). The CLI may be out of date. Update it, then try again.\n",
  ],
  [
    "poll: ended expired",
    { status: "failed", failure: { step: "poll_device_login", ended: "expired" } },
    "The code expired before it was approved.\n\nTo get a new code, run:\n  inbots auth login\n",
  ],
  [
    "poll: unavailable at the deadline",
    { status: "failed", failure: { step: "poll_device_login", apiFailure: failure("unavailable") } },
    "Lost contact with Inbots, and the code expired while waiting (connection refused).\n\nCheck your connection, then run:\n  inbots auth login\n",
  ],
  [
    "poll: cannot_continue",
    { status: "failed", failure: { step: "poll_device_login", ended: "cannot_continue", reason: "already completed" } },
    "This sign-in can't continue (already completed).\n\nTo start a new one, run:\n  inbots auth login\n",
  ],
  [
    "save_sign_in, revoked",
    { status: "failed", failure: { step: "save_sign_in", reason: "disk full", tokenRevoked: true } },
    "Approved, but the sign-in couldn't be saved (disk full). The new token was revoked, so nothing is left behind.\n\nFix that, then run:\n  inbots auth login\n",
  ],
  [
    "save_sign_in, not revoked",
    { status: "failed", failure: { step: "save_sign_in", reason: "disk full", tokenRevoked: false } },
    "Approved, but the sign-in couldn't be saved (disk full), and the new token couldn't be revoked. Unused, it stops working after 90 days.\n\nFix that, then run:\n  inbots auth login\n",
  ],
];

test("each outcome prints exactly its text from Messages on stderr, exits with its code, and prints nothing on stdout", async () => {
  for (const [row, outcome, text] of LOGIN_TEXTS) assert.equal(loginOutcomeText(outcome), text, row);

  const signedIn = setUp(approved);
  assert.equal(await signedIn.run(), 0);
  assert.deepEqual(signedIn.out, []);
  assert.equal(
    signedIn.err.join(""),
    "To sign in, open https://www.inbots.co/cli and enter this code:\n\n    WDJB-MJHT\n\nIf you're an agent, ask your user to do this.\nOpened it in your browser.\nWaiting for approval… (Ctrl-C to cancel)\nSigned in as harmit@example.com.\n",
  );

  const expired = setUp({ startDeviceLogin: [{ ok: true, data: DEVICE }], pollDeviceLogin: [{ ok: true, data: { status: "expired" } }] });
  assert.equal(await expired.run(), 1);
  assert.deepEqual(expired.out, []);
  assert.ok(expired.err.join("").endsWith("The code expired before it was approved.\n\nTo get a new code, run:\n  inbots auth login\n"));
});

test("--no-browser, or canOpenBrowser false, means openInBrowser is never called", async () => {
  const flag = setUp(approved);
  assert.equal(await flag.run(["--no-browser"]), 0);
  assert.deepEqual(flag.opened, []);
  assert.ok(!flag.err.join("").includes("Opened it in your browser."));

  const headless = setUp(approved, { canOpenBrowser: false });
  assert.equal(await headless.run(), 0);
  assert.deepEqual(headless.opened, []);

  const desktop = setUp(approved);
  await desktop.run();
  assert.deepEqual(desktop.opened, ["https://www.inbots.co/cli"]);
});

test("an unknown flag or a positional argument exits 2 with the usage line", async () => {
  for (const args of [["--verbose"], ["now"]]) {
    const { run, err, out } = setUp(approved);
    assert.equal(await run(args), 2, args.join(" "));
    assert.ok(err.join("").endsWith("\nUsage: inbots auth login [options]\n"), err.join(""));
    assert.deepEqual(out, []);
  }
});

test("the token never appears in any output", async () => {
  const stored = JSON.stringify({ token: OLD_TOKEN, user: { ...USER, email: "old@example.com" } });
  const { run, out, err, debug } = setUp(
    { ...approved, revokeCliToken: [{ ok: false, failure: failure("unavailable") }] },
    { stored },
  );
  assert.equal(await run(), 0);
  const printed = [...out, ...err].join("");
  for (const secret of [TOKEN, OLD_TOKEN, DEVICE.deviceCode]) assert.ok(!printed.includes(secret), "a secret was printed");
  debug.assertNoSecrets([TOKEN, OLD_TOKEN, DEVICE.deviceCode, DEVICE.userCode]);
});

test("auth login --help and auth logout --help print the usage without building the ports", async () => {
  let portsBuilt = 0;
  const ports = () => {
    portsBuilt++;
    throw new Error("help built the ports");
  };
  const login = createAuthLoginCommand({ ports, hostname: () => "laptop", sleep: async () => {}, canOpenBrowser: false, openInBrowser: () => false });
  const table = { auth: { summary: "Sign in or out", subcommands: { login, logout: createAuthLogoutCommand({ ports }) } } };
  const LOGIN_HELP =
    "Sign this machine in to Inbots\n\nUsage: inbots auth login [options]\n\nOptions:\n" +
    "  --no-browser   Show the link and code, don't open a browser\n  -h, --help     Show this help\n\nExample:\n  inbots auth login\n";
  const LOGOUT_HELP =
    "Revoke this machine's sign-in and remove it\n\nUsage: inbots auth logout [options]\n\nOptions:\n  -h, --help   Show this help\n\nExample:\n  inbots auth logout\n";
  for (const [argv, help] of [
    [["auth", "login", "--help"], LOGIN_HELP],
    [["auth", "login", "-h"], LOGIN_HELP],
    [["auth", "logout", "--help"], LOGOUT_HELP],
  ] as const) {
    let out = "";
    const io = { writeOut: (text: string) => void (out += text), writeErr: () => {} };
    assert.equal(await dispatch(table, [...argv], io, new AbortController().signal, NO_DEBUG), 0, argv.join(" "));
    assert.equal(out, help);
  }
  assert.equal(portsBuilt, 0);
});
