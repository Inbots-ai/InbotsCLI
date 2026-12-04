import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createKeychainSecretStore,
  meansNoKeychain,
} from "../../../src/adapters/driven/secret-store/keychain-secret-store.ts";
import type { KeyringModule } from "../../../src/adapters/driven/secret-store/keychain-secret-store.ts";
import { SecretStoreUnavailableError } from "../../../src/adapters/driven/secret-store/secret-store-picker.ts";
import { fakeDebugLog } from "../../support/fake-debug-log.ts";

const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

// A keyring module backed by a Map. `behaviour` can make a call fail or hang.
function fakeKeyring(behaviour: { construct?: Error; call?: Error; hang?: boolean } = {}) {
  const passwords = new Map<string, string>();
  const constructed: unknown[][] = [];
  const module: KeyringModule = {
    AsyncEntry: class {
      readonly #name: string;
      constructor(service: string, name: string, options?: unknown) {
        constructed.push([service, name, options]);
        if (behaviour.construct) throw behaviour.construct;
        this.#name = name;
      }
      async getPassword() {
        await settle(behaviour);
        return passwords.get(this.#name) ?? null;
      }
      async setPassword(password: string) {
        await settle(behaviour);
        passwords.set(this.#name, password);
      }
      async deleteCredential() {
        await settle(behaviour);
        return passwords.delete(this.#name);
      }
    },
  };
  return { module, passwords, constructed };
}

function settle(behaviour: { call?: Error; hang?: boolean }): Promise<void> {
  if (behaviour.hang) return new Promise(() => {});
  return behaviour.call ? Promise.reject(behaviour.call) : Promise.resolve();
}

function keychainStore(platform: NodeJS.Platform, module: KeyringModule | Error) {
  const debug = fakeDebugLog();
  const store = createKeychainSecretStore({
    platform,
    debug: debug.log,
    loadKeyring: () => (module instanceof Error ? Promise.reject(module) : Promise.resolve(module)),
  });
  return { store, debug };
}

const signal = new AbortController().signal;

test("meansNoKeychain: a Linux construct throw and win32 NoStorageAccess are true; every darwin call error and every Linux call error are false", () => {
  assert.equal(meansNoKeychain("linux", "construct", coded("PlatformFailure")), true);
  assert.equal(meansNoKeychain("win32", "call", coded("NoStorageAccess")), true);
  assert.equal(meansNoKeychain("win32", "call", coded("PlatformFailure")), false);
  for (const code of ["NoStorageAccess", "PlatformFailure", "GenericFailure"]) {
    assert.equal(meansNoKeychain("darwin", "call", coded(code)), false, `darwin ${code}`);
    assert.equal(meansNoKeychain("linux", "call", coded(code)), false, `linux ${code}`);
  }
  assert.equal(meansNoKeychain("darwin", "construct", coded("PlatformFailure")), false);
});

test("meansNoKeychain: every load error is true", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    assert.equal(meansNoKeychain(platform, "load", new Error("Cannot find native binding")), true, platform);
  }
});

test("a keyring module that fails to load throws SecretStoreUnavailableError on darwin, linux and win32", async () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const { store, debug } = keychainStore(platform, new Error("Cannot find native binding"));
    await assert.rejects(store.read("cli-sign-in", signal), (error) => {
      assert.ok(error instanceof SecretStoreUnavailableError, platform);
      assert.match(error.message, /Cannot find native binding/);
      return true;
    });
    assert.deepEqual(debug.events[0], { event: "keychain.load", fields: { result: "failed", unavailable: true } });
  }
});

test("a call that doesn't answer within 60 s throws \"didn't answer within 60 s\" (mock timers)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store } = keychainStore("darwin", fakeKeyring({ hang: true }).module);
  const pending = store.read("cli-sign-in", signal);
  await new Promise(setImmediate); // let the call reach its timer
  t.mock.timers.tick(60_000);
  await assert.rejects(pending, (error) => {
    assert.ok(!(error instanceof SecretStoreUnavailableError));
    assert.equal((error as Error).message, "the system keychain didn't answer within 60 s");
    return true;
  });
});

test("an abort during a pending call rejects with AbortError at once", async () => {
  const controller = new AbortController();
  const { store } = keychainStore("darwin", fakeKeyring({ hang: true }).module);
  const pending = store.write("cli-sign-in", "secret-value", controller.signal);
  await new Promise(setImmediate);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("a call that loses the race leaves no timer or abort listener behind", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  let listeners = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = ((...args: Parameters<typeof add>) => (listeners++, add(...args))) as typeof add;
  controller.signal.removeEventListener = ((...args: Parameters<typeof remove>) => (listeners--, remove(...args))) as typeof remove;
  const { store } = keychainStore("darwin", fakeKeyring({ hang: true }).module);

  const timedOut = store.read("cli-sign-in", controller.signal);
  await new Promise(setImmediate);
  t.mock.timers.tick(60_000);
  await assert.rejects(timedOut);
  assert.equal(listeners, 0, "the timeout removed the abort listener");

  const aborted = store.read("cli-sign-in", controller.signal);
  await new Promise(setImmediate);
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  assert.equal(listeners, 0, "the abort cleared the timer and listener (one cleanUp clears both)");
});

test("a null password reads as undefined, and removing an absent entry is fine", async () => {
  const { store } = keychainStore("darwin", fakeKeyring().module);
  assert.equal(await store.read("cli-sign-in", signal), undefined);
  await store.remove("cli-sign-in", signal);
  assert.deepEqual(await store.write("cli-sign-in", "s", signal), { type: "keychain" });
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "s", location: { type: "keychain" } });
});

test("an entry is built once per name per process, for the inbots service, pinned to Secret Service", async () => {
  const keyring = fakeKeyring();
  const { store } = keychainStore("linux", keyring.module);
  await store.read("cli-sign-in", signal);
  await store.write("cli-sign-in", "s", signal);
  await store.remove("cli-sign-in", signal);
  await store.read("agent:helper", signal);
  assert.deepEqual(keyring.constructed, [
    ["inbots", "cli-sign-in", { linux: { store: "secret-service" } }],
    ["inbots", "agent:helper", { linux: { store: "secret-service" } }],
  ]);
});

test("a darwin 'default keychain could not be found' refusal names the HOME cause, not unlock", async () => {
  const mac = keychainStore("darwin", fakeKeyring({ call: coded("GenericFailure", "Platform failure: A default keychain could not be found.") }).module);
  await assert.rejects(mac.store.read("cli-sign-in", signal), (error) => {
    assert.ok(!(error instanceof SecretStoreUnavailableError));
    assert.equal(
      (error as Error).message,
      "the system keychain refused with GenericFailure: Platform failure: A default keychain could not be found.; macOS found no default keychain; if HOME points at another folder, run with your own HOME",
    );
    return true;
  });
});

test("a Linux construct throw and a win32 NoStorageAccess call are unavailable; a darwin refusal names the code and the unlock fix", async () => {
  const linux = keychainStore("linux", fakeKeyring({ construct: coded("PlatformFailure", "No DBus session or Secret Service provider found") }).module);
  await assert.rejects(linux.store.read("cli-sign-in", signal), SecretStoreUnavailableError);

  const windows = keychainStore("win32", fakeKeyring({ call: coded("NoStorageAccess", "ERROR_NO_SUCH_LOGON_SESSION") }).module);
  await assert.rejects(windows.store.read("cli-sign-in", signal), SecretStoreUnavailableError);
  assert.equal(windows.debug.events.at(-1)?.fields.unavailable, true);

  const mac = keychainStore("darwin", fakeKeyring({ call: coded("NoStorageAccess", "User interaction is not allowed.") }).module);
  await assert.rejects(mac.store.write("cli-sign-in", "secret-value", signal), (error) => {
    assert.ok(!(error instanceof SecretStoreUnavailableError));
    assert.equal(
      (error as Error).message,
      "the system keychain refused with NoStorageAccess: User interaction is not allowed.; unlock it with security unlock-keychain",
    );
    return true;
  });
  assert.deepEqual(mac.debug.events.at(-1)?.fields, { op: "write", ms: mac.debug.events.at(-1)?.fields.ms ?? 0, result: "failed", code: "NoStorageAccess", unavailable: false });
  mac.debug.assertNoSecrets(["secret-value"]);
});
