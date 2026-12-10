import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { stopOnSignals, type SignalProcess } from "../../../src/adapters/driving/cli/stop-signals.ts";
import { fakeDebugLog } from "../../support/fake-debug-log.ts";

function fakeProcess() {
  const emitter = new EventEmitter();
  const exits: number[] = [];
  const proc = Object.assign(emitter, {
    exit: (code: number) => void exits.push(code),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  }) as unknown as SignalProcess & EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  return { proc, exits };
}

function started() {
  const { proc, exits } = fakeProcess();
  const controller = new AbortController();
  const written: string[] = [];
  const debug = fakeDebugLog();
  const clock = { ms: 0 };
  const signals = stopOnSignals(proc, controller, (text) => written.push(text), debug.log, () => clock.ms);
  return { proc, exits, controller, written, signals, debug, clock };
}

function epipe(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

test("the first SIGINT, SIGTERM or SIGHUP aborts the run, and nothing exits", () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const { proc, exits, controller, debug } = started();
    proc.emit(signal);
    assert.equal(controller.signal.aborted, true, signal);
    assert.deepEqual(exits, []);
    assert.deepEqual(debug.events, [{ event: "signals.received", fields: { signal, count: 1 } }]);
  }
});

test("a second Ctrl-C prints the quit warning and exits 130; with none set it exits silently", () => {
  const warned = started();
  warned.signals.warnOnQuit("Quitting now; webhooks stay on.\n");
  warned.proc.emit("SIGINT");
  warned.clock.ms = 600;
  warned.proc.emit("SIGINT");
  assert.deepEqual(warned.written, ["Quitting now; webhooks stay on.\n"]);
  assert.deepEqual(warned.exits, [130]);

  const silent = started();
  silent.proc.emit("SIGINT");
  silent.clock.ms = 600;
  silent.proc.emit("SIGINT");
  assert.deepEqual(silent.written, []);
  assert.deepEqual(silent.exits, [130]);
});

test("a SIGINT under 500 ms after the first is npx forwarding the same Ctrl-C: ignored, so the clean-up runs", () => {
  const { proc, exits, controller, written, signals, debug, clock } = started();
  signals.warnOnQuit("Quitting now; webhooks stay on.\n");
  proc.emit("SIGINT");
  clock.ms = 5;
  proc.emit("SIGINT");
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(exits, []);
  assert.deepEqual(written, []);
  assert.deepEqual(debug.events.at(-1), { event: "signals.repeat_ignored", fields: { signal: "SIGINT" } });

  clock.ms = 600; // a real second Ctrl-C after the window still quits at once
  proc.emit("SIGINT");
  assert.deepEqual(exits, [130]);
});

test("a Ctrl-C right after a SIGTERM is inside the window too; a later one quits", () => {
  const { proc, exits, clock } = started();
  proc.emit("SIGTERM");
  clock.ms = 100;
  proc.emit("SIGINT");
  assert.deepEqual(exits, []);
  clock.ms = 500;
  proc.emit("SIGINT");
  assert.deepEqual(exits, [130]);
});

test("a second SIGTERM or SIGHUP doesn't exit", () => {
  for (const signal of ["SIGTERM", "SIGHUP"]) {
    const { proc, exits } = started();
    proc.emit(signal);
    proc.emit(signal);
    assert.deepEqual(exits, [], signal);
  }
});

test("after a hangup, EPIPE and EIO on stdout or stderr are swallowed once listen asked for it", () => {
  const { proc, signals } = started();
  signals.ignoreBrokenPipeAfterHangup();
  proc.emit("SIGHUP");
  proc.stdout.emit("error", epipe("EPIPE"));
  proc.stderr.emit("error", epipe("EIO"));
});

test("EPIPE before a hangup, another code after one, or EPIPE without the call still fails", () => {
  const before = started();
  before.signals.ignoreBrokenPipeAfterHangup();
  assert.throws(() => before.proc.stdout.emit("error", epipe("EPIPE")), /EPIPE/);

  before.proc.emit("SIGHUP");
  assert.throws(() => before.proc.stderr.emit("error", epipe("ENOSPC")), /ENOSPC/);

  const never = started();
  never.proc.emit("SIGHUP");
  assert.throws(() => never.proc.stdout.emit("error", epipe("EPIPE")), /EPIPE/); // no listener: EventEmitter throws
});
