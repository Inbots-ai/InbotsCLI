// The fake lock must refuse and release the way file-listener-lock does, or listen's tests prove nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ListenerInfo } from "../../src/ports/listener-lock.ts";
import { fakeListenerLock } from "../support/fake-listener-lock.ts";

const signal = new AbortController().signal;
const info = (instanceId: string): ListenerInfo => ({
  instanceId,
  pid: 100,
  port: 7777,
  controlPort: 50000,
  url: "https://abc.example",
  startedAt: "2026-12-02T00:00:00.000Z",
});
const TOKEN = "t".repeat(64);

test("a second listener is refused and told who holds the lock, without its stop token", async () => {
  const lock = fakeListenerLock();
  assert.deepEqual(await lock.claim(info("one"), TOKEN), { ok: true });
  assert.equal(lock.stopToken, TOKEN);
  assert.deepEqual(await lock.claim(info("two"), TOKEN), { ok: false, holder: info("one") });
});

test("release by another listener leaves the lock alone", async () => {
  const lock = fakeListenerLock(info("one"));
  await lock.release(info("two"));
  assert.equal((await lock.readState()).status, "running");
  await lock.release(info("one"));
  assert.equal((await lock.readState()).status, "stopped");
});

test("recorded activity is merged and survives the listener stopping", async () => {
  const lock = fakeListenerLock(info("one"));
  await lock.recordActivity({ lastEventAt: "a" });
  await lock.recordActivity({ lastError: { at: "t", message: "b" } });
  await lock.release(info("one"));
  assert.deepEqual(await lock.readState(), { status: "stopped", activity: { lastEventAt: "a", lastError: { at: "t", message: "b" } } });
});

test("stopHolder frees the lock with the scripted answer", async () => {
  const lock = fakeListenerLock(info("one"));
  lock.stopAnswer = { status: "killed" };
  assert.deepEqual(await lock.stopHolder(info("one"), signal), { status: "killed" });
  assert.deepEqual(await lock.claim(info("two"), TOKEN), { ok: true });
});
