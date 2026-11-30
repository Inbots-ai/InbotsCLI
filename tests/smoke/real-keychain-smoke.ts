// The real keychain, run only by CI's keychain-smoke job (never by npm test, which
// must not touch a developer's keychain). On macOS and Windows it writes, reads and
// removes one entry. On headless Ubuntu there is no Secret Service, so it expects
// SecretStoreUnavailableError, which proves the secret-service pin: unpinned, the
// library would fall back to an in-memory store and "work".
import assert from "node:assert/strict";
import { createKeychainSecretStore } from "../../src/adapters/driven/secret-store/keychain-secret-store.ts";
import { SecretStoreUnavailableError } from "../../src/adapters/driven/secret-store/secret-store-picker.ts";
import { NO_DEBUG } from "../../src/adapters/driven/stderr-debug-log.ts";

const NAME = "inbots-ci-smoke";
const signal = new AbortController().signal;
const store = createKeychainSecretStore({ platform: process.platform, debug: NO_DEBUG });

if (process.platform === "linux") {
  await assert.rejects(store.write(NAME, "smoke", signal), SecretStoreUnavailableError);
  console.log("linux: no Secret Service, SecretStoreUnavailableError as expected");
} else {
  const secret = `smoke-${Date.now()}`;
  assert.deepEqual(await store.write(NAME, secret, signal), { type: "keychain" });
  assert.deepEqual(await store.read(NAME, signal), { secret, location: { type: "keychain" } });
  await store.remove(NAME, signal);
  assert.equal(await store.read(NAME, signal), undefined);
  console.log(`${process.platform}: write, read and remove worked`);
}
