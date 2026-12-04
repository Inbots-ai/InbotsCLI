// The system keychain (macOS Keychain, Windows Credential Manager, Linux Secret
// Service), through @napi-rs/keyring.
import type { DebugLog } from "../../../ports/debug-log.ts";
import type { SecretStore } from "../../../ports/secret-store.ts";
import { SecretStoreUnavailableError } from "./secret-store-picker.ts";

const KEYCHAIN_SERVICE = "inbots";
const KEYCHAIN_TIMEOUT_MS = 60_000;
const TIMED_OUT = Symbol("keychain timed out");
// ponytail: matched on the message; the library reports errSecNoDefaultKeychain only as GenericFailure. If its
// wording changes, the unlock line comes back.
const NO_DEFAULT_KEYCHAIN = /default keychain could not be found/i;
const NO_DEFAULT_KEYCHAIN_FIX = "macOS found no default keychain; if HOME points at another folder, run with your own HOME";

// Only the part of @napi-rs/keyring this file uses, so tests can pass a fake.
export type KeyringModule = {
  AsyncEntry: new (service: string, name: string, options?: { linux?: { store?: "secret-service" } }) => KeyringEntry;
};
type KeyringEntry = {
  getPassword(): Promise<string | null>;
  setPassword(password: string): Promise<void>;
  deleteCredential(): Promise<boolean>;
};

// What "there is no keychain on this machine" looks like, from the library's
// source (cli-engineer-a/auth-plan/keyring-and-ports.md):
// - load: no prebuilt binary, or npm skipped the optional platform package;
// - Linux construct: the pinned Secret Service store connects at construction;
// - win32 NoStorageAccess: only ERROR_NO_SUCH_LOGON_SESSION maps to it.
// darwin never qualifies: a Mac always has a login keychain, and its
// NoStorageAccess also covers read-only and permission errors.
export function meansNoKeychain(platform: NodeJS.Platform, phase: "load" | "construct" | "call", error: unknown): boolean {
  if (phase === "load") return true;
  if (phase === "construct") return platform === "linux";
  return platform === "win32" && errorCode(error) === "NoStorageAccess";
}

export function createKeychainSecretStore(options: {
  platform: NodeJS.Platform;
  debug: DebugLog;
  loadKeyring?: () => Promise<KeyringModule>;
}): SecretStore {
  const { platform, debug } = options;
  // A dynamic import on first use: with --external, a static import would load the
  // native module on every run, help and --version included.
  const loadKeyring = options.loadKeyring ?? (() => import("@napi-rs/keyring") as Promise<KeyringModule>);
  let keyring: Promise<KeyringModule> | undefined;
  // One entry per name per process: on Linux each construction opens a D-Bus connection.
  const entries = new Map<string, KeyringEntry>();

  return {
    async read(name, signal) {
      const secret = await call("read", name, signal, (entry) => entry.getPassword());
      return secret === null ? undefined : { secret, location: { type: "keychain" } };
    },
    async write(name, secret, signal) {
      await call("write", name, signal, (entry) => entry.setPassword(secret));
      return { type: "keychain" };
    },
    async remove(name, signal) {
      await call("remove", name, signal, (entry) => entry.deleteCredential());
    },
  };

  async function call<T>(
    op: string,
    name: string,
    signal: AbortSignal,
    run: (entry: KeyringEntry) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const entry = await entryFor(name);
    const startedAt = performance.now();
    try {
      const result = await raceTimeoutAndSignal(run(entry), signal);
      debug("keychain.call", { op, ms: elapsedMs(startedAt), result: "ok" });
      return result;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error === TIMED_OUT) {
        debug("keychain.call", { op, ms: elapsedMs(startedAt), result: "timeout" });
        throw new Error(`the system keychain didn't answer within ${KEYCHAIN_TIMEOUT_MS / 1000} s`);
      }
      const unavailable = meansNoKeychain(platform, "call", error);
      debug("keychain.call", { op, ms: elapsedMs(startedAt), result: "failed", code: errorCode(error) ?? "none", unavailable });
      if (unavailable) throw new SecretStoreUnavailableError(`no system keychain for this login (${messageOf(error)})`);
      throw new Error(keychainFailureReason(error));
    }
  }

  async function entryFor(name: string): Promise<KeyringEntry> {
    const existing = entries.get(name);
    if (existing !== undefined) return existing;

    keyring ??= loadKeyring();
    let module: KeyringModule;
    try {
      module = await keyring;
      debug("keychain.load", { result: "ok" });
    } catch (error) {
      debug("keychain.load", { result: "failed", unavailable: true });
      throw new SecretStoreUnavailableError(`the keychain library couldn't load on this machine (${messageOf(error)})`);
    }

    try {
      const entry = new module.AsyncEntry(KEYCHAIN_SERVICE, name, { linux: { store: "secret-service" } });
      entries.set(name, entry);
      return entry;
    } catch (error) {
      const unavailable = meansNoKeychain(platform, "construct", error);
      debug("keychain.call", { op: "construct", result: "failed", code: errorCode(error) ?? "none", unavailable });
      if (unavailable) throw new SecretStoreUnavailableError(`no system keychain on this machine (${messageOf(error)})`);
      throw new Error(keychainFailureReason(error));
    }
  }

  function keychainFailureReason(error: unknown): string {
    const code = errorCode(error);
    const fix =
      platform !== "darwin" ? "unlock or allow the keychain"
      : NO_DEFAULT_KEYCHAIN.test(messageOf(error)) ? NO_DEFAULT_KEYCHAIN_FIX
      : "unlock it with security unlock-keychain";
    return `the system keychain refused${code === undefined ? "" : ` with ${code}`}: ${messageOf(error)}; ${fix}`;
  }
}

// The library's own signal can't cancel a call that has started, so the timeout
// and Ctrl-C are a race. A call that loses still runs; bin.ts's exit guard ends
// the process if it keeps Node alive.
function raceTimeoutAndSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanUp = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      cleanUp();
      reject(TIMED_OUT);
    }, KEYCHAIN_TIMEOUT_MS);
    const onAbort = () => {
      cleanUp();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(cleanUp);
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
