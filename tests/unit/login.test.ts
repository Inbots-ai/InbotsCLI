import assert from "node:assert/strict";
import { test } from "node:test";
import { login, machineNameFrom, type LoginOutcome } from "../../src/core/auth/login.ts";
import { CLI_SIGN_IN_SECRET_NAME, decodeCliSignIn, encodeCliSignIn } from "../../src/core/auth/stored-cli-sign-in.ts";
import type { ApiFailure, ApiResult, CliSignIn, DeviceLogin, DeviceLoginPoll } from "../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript, type ScriptedAnswer } from "../support/fake-inbots-api.ts";
import { fakeSecretStore, type FakeSecretStore } from "../support/fake-secret-store.ts";

const DEVICE: DeviceLogin = {
  deviceCode: "device-code-secret",
  userCode: "WDJB-MJHT",
  verificationUri: "https://inbots.test/cli",
  intervalSeconds: 5,
  expiresInSeconds: 900,
};
const NEW_SIGN_IN: CliSignIn = { token: "inb_cli_new_secret", user: { id: "u1", username: "ada", email: "ada@example.com" } };
const OLD_SIGN_IN: CliSignIn = { token: "inb_cli_old_secret", user: { id: "u1", username: "ada", email: "old@example.com" } };
const SECRETS = [NEW_SIGN_IN.token, OLD_SIGN_IN.token, DEVICE.deviceCode, DEVICE.userCode, NEW_SIGN_IN.user.email, OLD_SIGN_IN.user.email];

const ok = <T>(data: T): ApiResult<T> => ({ ok: true, data });
const fail = (type: ApiFailure["type"]): ApiResult<never> => ({ ok: false, failure: { type, reason: `${type} reason` } });
const pending = ok<DeviceLoginPoll>({ status: "pending" });
const approved = ok<DeviceLoginPoll>({ status: "approved", signIn: NEW_SIGN_IN });
const revoked = ok({ status: "revoked" } as const);

type SetUp = { stored?: string; controller?: AbortController; sleep?: (ms: number, signal: AbortSignal) => Promise<void> };

function setUp(script: InbotsApiScript, options: SetUp = {}) {
  const api = fakeInbotsApi({ startDeviceLogin: [ok(DEVICE)], ...script });
  const secrets = fakeSecretStore(options.stored === undefined ? {} : { [CLI_SIGN_IN_SECRET_NAME]: options.stored });
  const debug = fakeDebugLog();
  const controller = options.controller ?? new AbortController();
  const sleeps: number[] = [];
  const reported: string[] = [];
  const run = async (): Promise<LoginOutcome> => {
    try {
      return await login(
        { api, secrets, debug: debug.log },
        {
          hostname: "  ada-laptop ",
          sleep: async (ms, signal) => {
            sleeps.push(ms);
            await options.sleep?.(ms, signal);
            signal.throwIfAborted();
          },
          onCodeReady: (code) => reported.push(`code ${code.userCode} at ${code.verificationUri}, polls so far ${countPolls()}`),
          onStillTrying: () => reported.push(`still trying, polls so far ${countPolls()}`),
        },
        controller.signal,
      );
    } finally {
      debug.assertNoSecrets(SECRETS);
    }
  };
  const countPolls = () => api.calls.filter((call) => call.method === "pollDeviceLogin").length;
  return { api, secrets, debug, sleeps, reported, run };
}

/** Ctrl-C in the middle of a call: fires the signal, then throws the AbortError the port would. */
function abortsMidCall(controller: AbortController): ScriptedAnswer<never> {
  return (signal) => {
    controller.abort();
    throw signal.reason;
  };
}

const storedToken = (secrets: FakeSecretStore) => {
  const secret = secrets.secrets.get(CLI_SIGN_IN_SECRET_NAME);
  return secret === undefined ? undefined : decodeCliSignIn(secret)?.token;
};
const methods = (api: ReturnType<typeof fakeInbotsApi>) => api.calls.map((call) => call.method);
const revokedTokens = (api: ReturnType<typeof fakeInbotsApi>) =>
  api.calls.filter((call) => call.method === "revokeCliToken").map((call) => call.argument);

test("a stored sign-in doesn't stop login: the device flow runs, and the new token is saved over the old one", async () => {
  const { api, secrets, run } = setUp({ pollDeviceLogin: [approved], revokeCliToken: [revoked] }, { stored: encodeCliSignIn(OLD_SIGN_IN) });
  assert.equal((await run()).status, "signed_in");
  assert.deepEqual(methods(api), ["startDeviceLogin", "pollDeviceLogin", "revokeCliToken"]);
  assert.equal(storedToken(secrets), NEW_SIGN_IN.token);
});

test("the old token is revoked only after the new one is saved, and replaced carries the old email with tokenRevoked true", async () => {
  let storedWhenRevoked: string | undefined;
  const { api, secrets, run } = setUp(
    {
      pollDeviceLogin: [approved],
      revokeCliToken: [
        () => {
          storedWhenRevoked = storedToken(secrets);
          return revoked;
        },
      ],
    },
    { stored: encodeCliSignIn(OLD_SIGN_IN) },
  );
  assert.deepEqual(await run(), {
    status: "signed_in",
    email: NEW_SIGN_IN.user.email,
    storedIn: { type: "keychain" },
    replaced: { email: OLD_SIGN_IN.user.email, tokenRevoked: true },
  });
  assert.equal(storedWhenRevoked, NEW_SIGN_IN.token);
  assert.deepEqual(revokedTokens(api), [OLD_SIGN_IN.token]);
});

test("an already_invalid old token counts as revoked", async () => {
  const { run } = setUp(
    { pollDeviceLogin: [approved], revokeCliToken: [ok({ status: "already_invalid" } as const)] },
    { stored: encodeCliSignIn(OLD_SIGN_IN) },
  );
  const outcome = await run();
  assert.deepEqual(outcome.status === "signed_in" && outcome.replaced, { email: OLD_SIGN_IN.user.email, tokenRevoked: true });
});

test("a failed revoke of the old token still returns signed_in, with tokenRevoked false", async () => {
  for (const type of ["unavailable", "rejected", "malformed"] as const) {
    const { secrets, run } = setUp({ pollDeviceLogin: [approved], revokeCliToken: [fail(type)] }, { stored: encodeCliSignIn(OLD_SIGN_IN) });
    const outcome = await run();
    assert.equal(outcome.status === "signed_in" && outcome.replaced?.tokenRevoked, false, type);
    assert.equal(storedToken(secrets), NEW_SIGN_IN.token, type);
  }
});

test("a failed login (any step) leaves the old sign-in stored and revokes nothing", async () => {
  const failingScripts: InbotsApiScript[] = [
    { startDeviceLogin: [fail("unavailable")] },
    { pollDeviceLogin: [fail("rejected")] },
    { pollDeviceLogin: [ok({ status: "expired" })] },
    { pollDeviceLogin: [ok({ status: "cannot_continue", reason: "This code was already used." })] },
  ];
  for (const script of failingScripts) {
    const { api, secrets, run } = setUp(script, { stored: encodeCliSignIn(OLD_SIGN_IN) });
    assert.equal((await run()).status, "failed");
    assert.equal(storedToken(secrets), OLD_SIGN_IN.token);
    assert.deepEqual(revokedTokens(api), []);
  }
  // A failed save revokes only the new token, as cleanup; the old one is left stored and working.
  const { api, secrets, run } = setUp({ pollDeviceLogin: [approved], revokeCliToken: [revoked] }, { stored: encodeCliSignIn(OLD_SIGN_IN) });
  secrets.fail.write = new Error("the system keychain didn't answer within 60 s");
  assert.equal((await run()).status, "failed");
  assert.equal(storedToken(secrets), OLD_SIGN_IN.token);
  assert.deepEqual(revokedTokens(api), [NEW_SIGN_IN.token]);
});

test("Ctrl-C during the old-token revoke still returns signed_in, with tokenRevoked false", async () => {
  const controller = new AbortController();
  const { secrets, run } = setUp(
    { pollDeviceLogin: [approved], revokeCliToken: [abortsMidCall(controller)] },
    { stored: encodeCliSignIn(OLD_SIGN_IN), controller },
  );
  const outcome = await run();
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(outcome.status === "signed_in" && outcome.replaced, { email: OLD_SIGN_IN.user.email, tokenRevoked: false });
  assert.equal(storedToken(secrets), NEW_SIGN_IN.token);
});

test("Ctrl-C during the save-failure revoke still returns failed at save_sign_in, with tokenRevoked false", async () => {
  const controller = new AbortController();
  const { secrets, run } = setUp({ pollDeviceLogin: [approved], revokeCliToken: [abortsMidCall(controller)] }, { controller });
  secrets.fail.write = new Error("the system keychain didn't answer within 60 s");
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "save_sign_in", reason: "the system keychain didn't answer within 60 s", tokenRevoked: false },
  });
  assert.equal(controller.signal.aborted, true);
});

test("an unreadable stored sign-in is ignored, and a new login overwrites it", async () => {
  const { api, secrets, run } = setUp({ pollDeviceLogin: [approved] }, { stored: "{not json" });
  const outcome = await run();
  assert.equal(outcome.status, "signed_in");
  assert.equal(outcome.status === "signed_in" && outcome.replaced, undefined);
  assert.equal(storedToken(secrets), NEW_SIGN_IN.token);
  assert.deepEqual(revokedTokens(api), []);
});

test("a secret-store read failure stops at read_stored_sign_in before any API call", async () => {
  const { api, secrets, run } = setUp({});
  secrets.fail.read = new Error("~/.inbots/credentials.json isn't valid JSON; delete it to sign in again");
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "read_stored_sign_in", reason: "~/.inbots/credentials.json isn't valid JSON; delete it to sign in again" },
  });
  assert.deepEqual(api.calls, []);
});

test("start failures stop at start_device_login, with no poll", async () => {
  for (const type of ["unavailable", "rejected", "malformed"] as const) {
    const { api, reported, run } = setUp({ startDeviceLogin: [fail(type)] });
    assert.deepEqual(await run(), { status: "failed", failure: { step: "start_device_login", apiFailure: { type, reason: `${type} reason` } } });
    assert.deepEqual(methods(api), ["startDeviceLogin"]);
    assert.deepEqual(reported, []);
  }
});

test("the code is reported before the first poll", async () => {
  const { api, reported, run } = setUp({ pollDeviceLogin: [pending, approved] });
  await run();
  assert.deepEqual(reported, [`code ${DEVICE.userCode} at ${DEVICE.verificationUri}, polls so far 0`]);
  // The trimmed hostname is the machine name, and every poll sends the device code.
  assert.deepEqual(api.calls.slice(0, 2), [
    { method: "startDeviceLogin", argument: "ada-laptop" },
    { method: "pollDeviceLogin", argument: DEVICE.deviceCode },
  ]);
});

test("pending polls wait the server's interval each time", async () => {
  const { sleeps, run } = setUp({ pollDeviceLogin: [pending, pending, pending, approved] });
  assert.equal((await run()).status, "signed_in");
  assert.deepEqual(sleeps, [5000, 5000, 5000, 5000]);
});

test("unavailable polls double the wait up to 60 s, and a reachable answer resets it ([5000, 10000, 20000, 40000, 60000, 60000, 5000])", async () => {
  const down = fail("unavailable");
  const { sleeps, run } = setUp({ pollDeviceLogin: [down, down, down, down, down, pending, approved] });
  assert.equal((await run()).status, "signed_in");
  assert.deepEqual(sleeps.slice(0, 7), [5000, 10000, 20000, 40000, 60000, 60000, 5000]);
});

test("login.poll: each poll emits login.poll with attempt, result and next_wait_ms, including the backoff waits", async () => {
  const { debug, run } = setUp({ pollDeviceLogin: [fail("unavailable"), pending, approved] });
  await run();
  assert.deepEqual(debug.events, [
    { event: "login.start", fields: { interval_s: 5, expires_in_s: 900 } },
    { event: "login.poll", fields: { attempt: 1, result: "unavailable", next_wait_ms: 10000 } },
    { event: "login.poll", fields: { attempt: 2, result: "pending", next_wait_ms: 5000 } },
    { event: "login.poll", fields: { attempt: 3, result: "approved" } },
    { event: "login.saved", fields: { stored_in: "keychain" } },
  ]);
});

test("onStillTrying fires once, at the third unavailable poll in a row", async () => {
  const down = fail("unavailable");
  const { reported, run } = setUp({ pollDeviceLogin: [down, down, pending, down, down, down, down, approved] });
  await run();
  assert.deepEqual(reported.slice(1), ["still trying, polls so far 6"]);
});

test("the server's expired stops at poll_device_login, with ended expired", async () => {
  const { api, run } = setUp({ pollDeviceLogin: [pending, ok({ status: "expired" })] });
  assert.deepEqual(await run(), { status: "failed", failure: { step: "poll_device_login", ended: "expired" } });
  assert.equal(api.calls.length, 3);
});

test("the CLI's own deadline ends as expired when the waits add up to expires_in", async () => {
  // 15 s to expire at a 5 s interval: three pending polls, then the CLI stops on its own.
  const { api, debug, run } = setUp({ startDeviceLogin: [ok({ ...DEVICE, expiresInSeconds: 15 })], pollDeviceLogin: [pending, pending, pending] });
  assert.deepEqual(await run(), { status: "failed", failure: { step: "poll_device_login", ended: "expired" } });
  assert.equal(api.calls.length, 4);
  assert.deepEqual(debug.events.at(-1), { event: "login.deadline", fields: { waited_ms: 15000 } });
});

test("an unavailable last poll at the deadline reports the unavailable failure", async () => {
  const { run } = setUp({ startDeviceLogin: [ok({ ...DEVICE, expiresInSeconds: 15 })], pollDeviceLogin: [pending, pending, fail("unavailable")] });
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "poll_device_login", apiFailure: { type: "unavailable", reason: "unavailable reason" } },
  });
});

test("cannot_continue, rejected and malformed polls stop at once, without retrying", async () => {
  const cases: [ApiResult<DeviceLoginPoll>, LoginOutcome][] = [
    [
      ok({ status: "cannot_continue", reason: "This code was already used." }),
      { status: "failed", failure: { step: "poll_device_login", ended: "cannot_continue", reason: "This code was already used." } },
    ],
    [fail("rejected"), { status: "failed", failure: { step: "poll_device_login", apiFailure: { type: "rejected", reason: "rejected reason" } } }],
    [fail("malformed"), { status: "failed", failure: { step: "poll_device_login", apiFailure: { type: "malformed", reason: "malformed reason" } } }],
  ];
  for (const [answer, expected] of cases) {
    const { api, secrets, run } = setUp({ pollDeviceLogin: [answer] });
    assert.deepEqual(await run(), expected);
    assert.deepEqual(methods(api), ["startDeviceLogin", "pollDeviceLogin"]);
    assert.deepEqual(secrets.calls.map((call) => call.method), ["read"]);
  }
});

test("approved saves under cli-sign-in and returns signed_in with where it was stored", async () => {
  const { secrets, run } = setUp({ pollDeviceLogin: [approved] });
  assert.deepEqual(await run(), { status: "signed_in", email: NEW_SIGN_IN.user.email, storedIn: { type: "keychain" } });
  assert.deepEqual(secrets.calls, [
    { method: "read", name: CLI_SIGN_IN_SECRET_NAME },
    { method: "write", name: CLI_SIGN_IN_SECRET_NAME },
  ]);
  assert.deepEqual(decodeCliSignIn(secrets.secrets.get(CLI_SIGN_IN_SECRET_NAME) ?? ""), NEW_SIGN_IN);
});

test("a failed save revokes the new token and reports tokenRevoked true", async () => {
  const { api, secrets, run } = setUp({ pollDeviceLogin: [approved], revokeCliToken: [revoked] });
  secrets.fail.write = new Error("the system keychain didn't answer within 60 s");
  assert.deepEqual(await run(), {
    status: "failed",
    failure: { step: "save_sign_in", reason: "the system keychain didn't answer within 60 s", tokenRevoked: true },
  });
  assert.deepEqual(revokedTokens(api), [NEW_SIGN_IN.token]);
});

test("a failed save whose revoke also fails reports tokenRevoked false", async () => {
  const { secrets, run } = setUp({ pollDeviceLogin: [approved], revokeCliToken: [fail("unavailable")] });
  secrets.fail.write = new Error("the system keychain didn't answer within 60 s");
  const outcome = await run();
  assert.equal(outcome.status === "failed" && outcome.failure.step === "save_sign_in" && outcome.failure.tokenRevoked, false);
});

test("an abort during a wait rejects with AbortError and saves nothing", async () => {
  const controller = new AbortController();
  const { api, secrets, run } = setUp(
    { pollDeviceLogin: [pending, approved] },
    { controller, sleep: async (ms) => void (ms > 0 && controller.abort()) },
  );
  await assert.rejects(run(), { name: "AbortError" });
  assert.deepEqual(methods(api), ["startDeviceLogin"]);
  assert.deepEqual(secrets.calls.map((call) => call.method), ["read"]);
});

test("machineNameFrom trims, cuts to 64 characters, and gives unknown for an empty name", () => {
  assert.equal(machineNameFrom("  ada-laptop\n"), "ada-laptop");
  assert.equal(machineNameFrom("x".repeat(80)), "x".repeat(64));
  assert.equal(machineNameFrom(""), "unknown");
  assert.equal(machineNameFrom("   "), "unknown");
});

test("Ctrl-C during the secret-store read rejects with AbortError, before any API call", async () => {
  const controller = new AbortController();
  controller.abort();
  const { api, run } = setUp({}, { controller });
  await assert.rejects(run(), { name: "AbortError" });
  assert.deepEqual(api.calls, []);
});

test("an approved token equal to the stored one is kept, not revoked", async () => {
  const { api, run } = setUp({ pollDeviceLogin: [approved] }, { stored: encodeCliSignIn(NEW_SIGN_IN) });
  assert.deepEqual(await run(), { status: "signed_in", email: NEW_SIGN_IN.user.email, storedIn: { type: "keychain" } });
  assert.deepEqual(revokedTokens(api), []);
});
