import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretStorePicker, SecretStoreUnavailableError } from "../../../src/adapters/driven/secret-store/secret-store-picker.ts";
import type { SecretLocation, SecretStore } from "../../../src/ports/secret-store.ts";
import { fakeDebugLog } from "../../support/fake-debug-log.ts";

const signal = new AbortController().signal;

// A store backed by a Map, which records its calls and can be told to fail.
function memoryStore(location: SecretLocation, failWith?: { read?: Error; write?: Error; remove?: Error }) {
  const secrets = new Map<string, string>();
  const calls: string[] = [];
  const store: SecretStore = {
    async read(name) {
      calls.push(`read ${name}`);
      if (failWith?.read) throw failWith.read;
      const secret = secrets.get(name);
      return secret === undefined ? undefined : { secret, location };
    },
    async write(name, secret) {
      calls.push(`write ${name}`);
      if (failWith?.write) throw failWith.write;
      secrets.set(name, secret);
      return location;
    },
    async remove(name) {
      calls.push(`remove ${name}`);
      if (failWith?.remove) throw failWith.remove;
      secrets.delete(name);
    },
  };
  return { store, secrets, calls };
}

const KEYCHAIN: SecretLocation = { type: "keychain" };
const FILE: SecretLocation = { type: "file", path: "/home/u/.inbots/credentials.json" };
const unavailable = () => new SecretStoreUnavailableError("no system keychain on this machine");

function picker(first: ReturnType<typeof memoryStore>, second: ReturnType<typeof memoryStore>) {
  const warnings: string[] = [];
  const debug = fakeDebugLog();
  const store = createSecretStorePicker(
    [
      { name: "keychain", store: first.store },
      { name: "file", store: second.store },
    ],
    (text) => void warnings.push(text),
    debug.log,
  );
  return { store, warnings, debug };
}

test("the first available store is used, and later stores are never read", async () => {
  const keychain = memoryStore(KEYCHAIN);
  const file = memoryStore(FILE);
  keychain.secrets.set("cli-sign-in", "k");
  const { store } = picker(keychain, file);
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "k", location: KEYCHAIN });
  assert.deepEqual(await store.write("cli-sign-in", "k2", signal), KEYCHAIN);
  assert.deepEqual(file.calls, ["remove cli-sign-in"]); // only the cleanup, never a read
});

test("an unavailable store is skipped, for read and for write", async () => {
  const keychain = memoryStore(KEYCHAIN, { read: unavailable(), write: unavailable(), remove: unavailable() });
  const file = memoryStore(FILE);
  const { store, debug } = picker(keychain, file);
  assert.deepEqual(await store.write("cli-sign-in", "f", signal), FILE);
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "f", location: FILE });
  assert.deepEqual(
    debug.events.filter(({ event }) => event.startsWith("secrets.")).map(({ event, fields }) => [event, fields.to ?? fields.from, fields.skipped]),
    [
      ["secrets.write", "file", "keychain"],
      ["secrets.read", "file", "keychain"],
    ],
  );
});

test("a timeout or refusal is thrown, never skipped, and later stores aren't read", async () => {
  const timedOut = new Error("the system keychain didn't answer within 60 s");
  const keychain = memoryStore(KEYCHAIN, { read: timedOut, write: timedOut });
  const file = memoryStore(FILE);
  file.secrets.set("cli-sign-in", "stale");
  const { store } = picker(keychain, file);
  await assert.rejects(store.read("cli-sign-in", signal), timedOut);
  await assert.rejects(store.write("cli-sign-in", "new", signal), timedOut);
  assert.deepEqual(file.calls, []);
});

test("a store with no entry passes the read to the next, so a sign-in written to the file is read when the keychain later appears", async () => {
  const keychain = memoryStore(KEYCHAIN);
  const file = memoryStore(FILE);
  file.secrets.set("cli-sign-in", "from-ssh");
  const { store } = picker(keychain, file);
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "from-ssh", location: FILE });
});

test("a write removes the copies in the stores after it", async () => {
  const keychain = memoryStore(KEYCHAIN);
  const file = memoryStore(FILE);
  file.secrets.set("cli-sign-in", "old");
  const { store, debug } = picker(keychain, file);
  await store.write("cli-sign-in", "new", signal);
  assert.equal(keychain.secrets.get("cli-sign-in"), "new");
  assert.equal(file.secrets.has("cli-sign-in"), false);
  assert.equal(debug.events.at(-1)?.fields.cleanup, "ok");
});

test("a failed cleanup after a write still returns the location, with one warning", async () => {
  const keychain = memoryStore(KEYCHAIN);
  const file = memoryStore(FILE, { remove: new Error(`${FILE.path} isn't valid JSON; delete it to sign in again`) });
  const { store, warnings, debug } = picker(keychain, file);
  assert.deepEqual(await store.write("cli-sign-in", "new", signal), KEYCHAIN);
  assert.deepEqual(warnings, [
    `Saved to the system keychain, but couldn't remove an older copy (${FILE.path} isn't valid JSON; delete it to sign in again).\n`,
  ]);
  assert.equal(debug.events.at(-1)?.fields.cleanup, "failed");
});

test("remove clears every store, even when one throws, then throws the first error", async () => {
  const refused = new Error("the system keychain refused");
  const keychain = memoryStore(KEYCHAIN, { remove: refused });
  const file = memoryStore(FILE);
  file.secrets.set("cli-sign-in", "f");
  const { store } = picker(keychain, file);
  await assert.rejects(store.remove("cli-sign-in", signal), refused);
  assert.equal(file.secrets.has("cli-sign-in"), false);

  const quiet = picker(memoryStore(KEYCHAIN, { remove: unavailable() }), memoryStore(FILE));
  await quiet.store.remove("cli-sign-in", signal); // an unavailable store isn't a failure
});

test("with every store unavailable, the last store's SecretStoreUnavailableError is thrown", async () => {
  const last = new SecretStoreUnavailableError("the file store is off");
  const { store } = picker(
    memoryStore(KEYCHAIN, { read: unavailable(), write: unavailable() }),
    memoryStore(FILE, { read: last, write: last }),
  );
  await assert.rejects(store.write("cli-sign-in", "x", signal), last);
  await assert.rejects(store.read("cli-sign-in", signal), last);
});
