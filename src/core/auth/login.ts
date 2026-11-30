// Device login: start it, show the code, poll until it's approved, save the sign-in, then revoke the one
// it replaced. Returns an outcome naming the step that broke; throws only AbortError, and only before the
// save (after it, Ctrl-C can't undo anything, so cleanup revokes just report that they didn't run).
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ApiFailure, CliSignIn, DeviceLogin, InbotsApi } from "../../ports/inbots-api.ts";
import type { SecretLocation, SecretStore } from "../../ports/secret-store.ts";
import { CLI_SIGN_IN_SECRET_NAME, decodeCliSignIn, encodeCliSignIn } from "./stored-cli-sign-in.ts";

export type AuthPorts = { api: InbotsApi; secrets: SecretStore; debug: DebugLog };

export type LoginOptions = {
  hostname: string;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  onCodeReady: (code: { userCode: string; verificationUri: string }) => void;
  onStillTrying: () => void;
};

export type LoginOutcome =
  | { status: "signed_in"; email: string; storedIn: SecretLocation; replaced?: ReplacedSignIn }
  | { status: "failed"; failure: LoginFailure };

export type ReplacedSignIn = { email: string; tokenRevoked: boolean }; // already_invalid counts as revoked

export type LoginFailure =
  | { step: "read_stored_sign_in"; reason: string }
  | { step: "start_device_login"; apiFailure: ApiFailure }
  | { step: "poll_device_login"; apiFailure: ApiFailure } // rejected or malformed at once; unavailable only at the deadline
  | { step: "poll_device_login"; ended: "expired" }
  | { step: "poll_device_login"; ended: "cannot_continue"; reason: string }
  | { step: "save_sign_in"; reason: string; tokenRevoked: boolean };

const MAX_WAIT_MS = 60_000;
const UNAVAILABLE_POLLS_BEFORE_STILL_TRYING = 3;
const MACHINE_NAME_MAX_LENGTH = 64; // contract rev 2 takes 1–64 characters

export async function login(ports: AuthPorts, options: LoginOptions, signal: AbortSignal): Promise<LoginOutcome> {
  const { api, secrets, debug } = ports;

  let replacing: CliSignIn | undefined;
  try {
    const stored = await secrets.read(CLI_SIGN_IN_SECRET_NAME, signal);
    // An unreadable sign-in is ignored; the save below overwrites it.
    replacing = stored && decodeCliSignIn(stored.secret);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return failed({ step: "read_stored_sign_in", reason: reasonOf(error) });
  }

  const started = await api.startDeviceLogin(machineNameFrom(options.hostname), signal);
  if (!started.ok) return failed({ step: "start_device_login", apiFailure: started.failure });
  const device = started.data;
  debug("login.start", { interval_s: device.intervalSeconds, expires_in_s: device.expiresInSeconds });
  options.onCodeReady({ userCode: device.userCode, verificationUri: device.verificationUri });

  const polled = await pollUntilApproved(api, device, options, debug, signal);
  if (!polled.ok) return failed(polled.failure);
  const signIn = polled.signIn;

  // The old sign-in stays stored until this write succeeds, so a failure never leaves the user with nothing.
  let storedIn: SecretLocation;
  try {
    storedIn = await secrets.write(CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn(signIn), signal);
  } catch (error) {
    const tokenRevoked = await revokeAsCleanup(api, signIn.token, signal);
    return failed({ step: "save_sign_in", reason: reasonOf(error), tokenRevoked });
  }
  debug("login.saved", { stored_in: storedIn.type });

  const signedIn = { status: "signed_in", email: signIn.user.email, storedIn } as const;
  // The same token twice never should happen; revoking it would sign out the new login.
  if (replacing === undefined || replacing.token === signIn.token) return signedIn;
  const tokenRevoked = await revokeAsCleanup(api, replacing.token, signal);
  debug("login.old_token", { revoked: tokenRevoked });
  return { ...signedIn, replaced: { email: replacing.user.email, tokenRevoked } };
}

export function machineNameFrom(hostname: string): string {
  return hostname.trim().slice(0, MACHINE_NAME_MAX_LENGTH).trim() || "unknown";
}

type PollResult = { ok: true; signIn: CliSignIn } | { ok: false; failure: LoginFailure };

async function pollUntilApproved(
  api: InbotsApi,
  device: DeviceLogin,
  options: LoginOptions,
  debug: DebugLog,
  signal: AbortSignal,
): Promise<PollResult> {
  const intervalMs = device.intervalSeconds * 1000;
  // ponytail: only the waits count toward the deadline, so when Inbots is unreachable each poll's 10 s
  // timeout can push the CLI past expires_in. The server's expired stays the authority; measure with
  // Date.now() if that ever matters.
  const deadlineMs = device.expiresInSeconds * 1000;
  let waitMs = intervalMs;
  let waitedMs = 0;
  let unavailableInARow = 0;

  for (let attempt = 1; ; attempt++) {
    await options.sleep(waitMs, signal);
    waitedMs += waitMs;
    const polled = await api.pollDeviceLogin(device.deviceCode, signal);
    const result = polled.ok ? polled.data.status : polled.failure.type;
    const stop = (failure: LoginFailure): PollResult => {
      debug("login.poll", { attempt, result });
      return { ok: false, failure };
    };

    let lastFailure: ApiFailure | undefined;
    if (polled.ok) {
      const poll = polled.data;
      if (poll.status === "approved") {
        debug("login.poll", { attempt, result });
        return { ok: true, signIn: poll.signIn };
      }
      if (poll.status === "expired") return stop({ step: "poll_device_login", ended: "expired" });
      if (poll.status === "cannot_continue") return stop({ step: "poll_device_login", ended: "cannot_continue", reason: poll.reason });
      waitMs = intervalMs; // pending
      unavailableInARow = 0;
    } else if (polled.failure.type === "unavailable") {
      lastFailure = polled.failure;
      waitMs = Math.min(waitMs * 2, MAX_WAIT_MS);
      unavailableInARow++;
      if (unavailableInARow === UNAVAILABLE_POLLS_BEFORE_STILL_TRYING) options.onStillTrying();
    } else {
      return stop({ step: "poll_device_login", apiFailure: polled.failure });
    }

    if (waitedMs >= deadlineMs) {
      debug("login.poll", { attempt, result });
      debug("login.deadline", { waited_ms: waitedMs });
      const failure: LoginFailure = lastFailure
        ? { step: "poll_device_login", apiFailure: lastFailure }
        : { step: "poll_device_login", ended: "expired" };
      return { ok: false, failure };
    }
    debug("login.poll", { attempt, result, next_wait_ms: waitMs });
  }
}

/** Best effort after the save: any failure, Ctrl-C's AbortError included, is reported as not revoked. */
async function revokeAsCleanup(api: InbotsApi, token: string, signal: AbortSignal): Promise<boolean> {
  try {
    return (await api.revokeCliToken(token, signal)).ok;
  } catch {
    return false;
  }
}

function failed(failure: LoginFailure): LoginOutcome {
  return { status: "failed", failure };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
