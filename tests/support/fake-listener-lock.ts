// Takes ListenerLock's place in core tests: one in-memory holder, recorded calls, and a scripted answer for
// stopHolder. No files, no processes.
import type { ListenerActivity, ListenerInfo, ListenerLock, StopResult } from "../../src/ports/listener-lock.ts";

export type FakeListenerLock = ListenerLock & {
  calls: (keyof ListenerLock)[];
  holder: ListenerInfo | undefined;
  stopToken: string | undefined; // what the holder claimed with; core tests check it was passed

  activity: ListenerActivity;
  /** What stopHolder answers; on "stopped" or "killed" the holder is cleared, as a real stop would. */
  stopAnswer: StopResult | Error;
  fail: Partial<Record<keyof ListenerLock, Error>>;
};

export function fakeListenerLock(holder?: ListenerInfo): FakeListenerLock {
  const lock: FakeListenerLock = {
    calls: [],
    holder,
    stopToken: undefined,
    activity: {},
    stopAnswer: { status: "stopped" },
    fail: {},
    async claim(listener, stopToken) {
      record("claim");
      if (lock.holder !== undefined && lock.holder.instanceId !== listener.instanceId) {
        return { ok: false, holder: lock.holder };
      }
      lock.holder = listener;
      lock.stopToken = stopToken;
      return { ok: true };
    },
    async release(listener) {
      record("release");
      if (lock.holder?.instanceId === listener.instanceId) lock.holder = undefined;
    },
    async readState() {
      record("readState");
      return lock.holder === undefined
        ? { status: "stopped", activity: { ...lock.activity } }
        : { status: "running", listener: lock.holder, activity: { ...lock.activity } };
    },
    async recordActivity(activity) {
      record("recordActivity");
      lock.activity = { ...lock.activity, ...activity };
    },
    async stopHolder(_holder, signal) {
      record("stopHolder");
      signal.throwIfAborted();
      if (lock.stopAnswer instanceof Error) throw lock.stopAnswer;
      lock.holder = undefined;
      return lock.stopAnswer;
    },
  };

  function record(method: keyof ListenerLock): void {
    lock.calls.push(method);
    const error = lock.fail[method];
    if (error) throw error;
  }

  return lock;
}
