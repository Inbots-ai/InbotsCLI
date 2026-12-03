import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSecretStore } from "../../../src/adapters/driven/secret-store/file-secret-store.ts";
import { fakeDebugLog } from "../../support/fake-debug-log.ts";

const signal = new AbortController().signal;
const onWindows = process.platform === "win32";

async function fileStore(t: { after(fn: () => Promise<void>): void }, platform: NodeJS.Platform = process.platform) {
  const root = await mkdtemp(join(tmpdir(), "inbots-file-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, ".inbots");
  const path = join(folder, "credentials.json");
  const warnings: string[] = [];
  const debug = fakeDebugLog();
  const store = createFileSecretStore({ path, platform, warn: (text) => void warnings.push(text), debug: debug.log });
  return { store, path, folder, warnings, debug };
}

test("the file is 0600 and its folder 0700 after a write, which returns the file location", { skip: onWindows }, async (t) => {
  const { store, path, folder, debug } = await fileStore(t);
  assert.deepEqual(await store.write("cli-sign-in", "secret-value", signal), { type: "file", path });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  debug.assertNoSecrets(["secret-value"]);
});

test("a missing file or name reads as undefined", async (t) => {
  const { store, debug } = await fileStore(t);
  assert.equal(await store.read("cli-sign-in", signal), undefined);
  await store.write("other", "x", signal);
  assert.equal(await store.read("cli-sign-in", signal), undefined);
  await store.remove("cli-sign-in", signal); // nothing stored is fine
  assert.equal(debug.events.at(-1)?.fields.result, "none");
});

test("a name like constructor or toString reads as undefined, never an inherited value", async (t) => {
  const { store } = await fileStore(t);
  await store.write("cli-sign-in", "a", signal);
  for (const name of ["constructor", "toString", "__proto__"]) assert.equal(await store.read(name, signal), undefined, name);
});

test("a write keeps the other names, and remove deletes only its own", async (t) => {
  const { store, path } = await fileStore(t);
  await store.write("cli-sign-in", "a", signal);
  await store.write("agent:helper", "b", signal);
  await store.write("cli-sign-in", "c", signal);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { "cli-sign-in": "c", "agent:helper": "b" });
  await store.remove("cli-sign-in", signal);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { "agent:helper": "b" });
  assert.deepEqual(await store.read("agent:helper", signal), { secret: "b", location: { type: "file", path } });
});

test("a write leaves no temp file behind and re-chmods an existing file to 0600", { skip: onWindows }, async (t) => {
  const { store, path, folder } = await fileStore(t);
  await mkdir(folder, { recursive: true });
  await writeFile(path, "{}\n", { mode: 0o644 });
  await chmod(path, 0o644);
  await store.write("cli-sign-in", "a", signal);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(folder), ["credentials.json"]);
});

test("a file wider than 0600 is still read, with one warning", { skip: onWindows }, async (t) => {
  const { store, path, folder, warnings } = await fileStore(t);
  await mkdir(folder, { recursive: true });
  await writeFile(path, JSON.stringify({ "cli-sign-in": "s" }));
  await chmod(path, 0o644);
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "s", location: { type: "file", path } });
  await store.read("cli-sign-in", signal);
  assert.deepEqual(warnings, [`${path} can be read by other users (mode 644). Run: chmod 600 ${path}\n`]);
});

test("invalid JSON throws an error naming the path, which says the file can be deleted", async (t) => {
  const { store, path, folder } = await fileStore(t);
  await mkdir(folder, { recursive: true });
  for (const content of ["{not json", "[]", '{"cli-sign-in": 5}']) {
    await writeFile(path, content, { mode: 0o600 });
    await assert.rejects(store.read("cli-sign-in", signal), {
      message: `${path} isn't valid JSON; delete it to sign in again`,
    });
  }
});

test("on win32 a wide mode gives no warning, and read and write still work (the 0600/0700 test skips on win32)", async (t) => {
  const { store, path, folder, warnings } = await fileStore(t, "win32");
  await mkdir(folder, { recursive: true });
  await writeFile(path, JSON.stringify({ "cli-sign-in": "s" }));
  if (!onWindows) await chmod(path, 0o644);
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "s", location: { type: "file", path } });
  await store.write("cli-sign-in", "t", signal);
  assert.deepEqual(await store.read("cli-sign-in", signal), { secret: "t", location: { type: "file", path } });
  assert.deepEqual(warnings, []);
});

test("concurrent writes from two stores on one file all survive (the write lock)", async (t) => {
  const { path, debug } = await fileStore(t);
  const store = createFileSecretStore({ path, platform: process.platform, warn: () => {}, debug: debug.log });
  const other = createFileSecretStore({ path, platform: process.platform, warn: () => {}, debug: debug.log });
  const names = Array.from({ length: 20 }, (_, i) => `agent:a${i}:webhook`);
  await Promise.all(names.map((name, i) => (i % 2 === 0 ? store : other).write(name, `secret-${i}`, signal)));
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), [...names].sort());
  assert.deepEqual(await readdir(join(path, "..")), ["credentials.json"], "the lock file is gone afterwards");
});

test("a lock held by a live run makes a write wait, then fail with the lock's path when it never frees", async (t) => {
  const { path, folder } = await fileStore(t);
  const store = createFileSecretStore({ path, platform: process.platform, warn: () => {}, debug: () => {}, lockWaitMs: 60 });
  await mkdir(folder, { recursive: true });
  await writeFile(`${path}.lock`, "");
  await assert.rejects(store.write("cli-sign-in", "a", signal), {
    message: `${path} is being changed by another inbots command; if none is running, delete ${path}.lock`,
  });
  await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" }, "nothing was written");
});

test("a lock left by a crashed run (older than 30 s) is removed and the write goes ahead", async (t) => {
  const { path, folder, debug } = await fileStore(t);
  const store = createFileSecretStore({ path, platform: process.platform, warn: () => {}, debug: debug.log, lockWaitMs: 60 });
  await mkdir(folder, { recursive: true });
  await writeFile(`${path}.lock`, "");
  const old = new Date(Date.now() - 60_000);
  await utimes(`${path}.lock`, old, old);
  await store.write("cli-sign-in", "a", signal);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { "cli-sign-in": "a" });
  assert.ok(debug.events.some((event) => event.fields.stale_lock_removed === true));
});

test("remove of a name that isn't stored creates no folder and takes no lock", async (t) => {
  const { store, folder } = await fileStore(t);
  await store.remove("cli-sign-in", signal);
  await assert.rejects(stat(folder), { code: "ENOENT" });
});

test("a disk error is wrapped with the path for people, and keeps the fs error as its cause for its code", async (t) => {
  const { store, path } = await fileStore(t);
  await mkdir(path, { recursive: true }); // credentials.json is a folder, so reading it fails with EISDIR
  await assert.rejects(store.read("cli-sign-in", signal), (error: Error) => {
    assert.ok(error.message.startsWith(`couldn't read ${path} (`), error.message);
    assert.equal((error.cause as { code?: string } | undefined)?.code, "EISDIR");
    return true;
  });
});
