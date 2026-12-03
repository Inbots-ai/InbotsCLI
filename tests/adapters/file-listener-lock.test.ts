import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm, stat, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFileListenerLock } from "../../src/adapters/driven/file-listener-lock.ts";
import type { ListenerInfo } from "../../src/ports/listener-lock.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";

const signal = new AbortController().signal;
const TOKEN = "a".repeat(64);
const OTHER_TOKEN = "b".repeat(64);

async function setUp(t: { after(fn: () => Promise<void> | void): void }, stopWaitMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), "inbots-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const debug = fakeDebugLog();
  const lock = createFileListenerLock({ dir, debug: debug.log, stopWaitMs });
  return { dir, lock, debug };
}

// Stands in for a running listener's control server: answers the liveness probe, and on a stop with the
// right token releases the lock the way listen would.
async function controlServer(t: { after(fn: () => Promise<void> | void): void }, instanceId: string, onStop?: (token: string | undefined) => Promise<void>) {
  const stops: (string | undefined)[] = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/listener") return void response.end(JSON.stringify({ instanceId }));
    if (request.method === "POST" && request.url === "/listener/stop") {
      const token = request.headers["inbots-stop-token"] as string | undefined;
      stops.push(token);
      await onStop?.(token);
      return void response.end("{}");
    }
    response.statusCode = 404;
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections(); // fetch keeps connections alive, which would hold close() open
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, stops };
}

function info(instanceId: string, controlPort: number, pid = process.pid): ListenerInfo {
  return { instanceId, pid, port: 7777, controlPort, url: "https://abc.example", startedAt: "2026-12-02T00:00:00.000Z" };
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  return child.pid ?? 999_999;
}

test("the first claim wins, and a second is refused while the holder answers its probe", async (t) => {
  const { lock } = await setUp(t);
  const control = await controlServer(t, "one");
  assert.deepEqual(await lock.claim(info("one", control.port), TOKEN), { ok: true });
  assert.deepEqual(await lock.claim(info("two", 1), OTHER_TOKEN), { ok: false, holder: info("one", control.port) });
});

test("the lock file is 0600 and holds the stop token, which readState and claim never return", async (t) => {
  const { lock, dir } = await setUp(t);
  const control = await controlServer(t, "one");
  await lock.claim(info("one", control.port), TOKEN);
  if (process.platform !== "win32") assert.equal((await stat(join(dir, "listener.lock"))).mode & 0o777, 0o600);
  assert.match(await readFile(join(dir, "listener.lock"), "utf8"), new RegExp(TOKEN));
  const refused = await lock.claim(info("two", 1), OTHER_TOKEN);
  const state = await lock.readState();
  assert.doesNotMatch(JSON.stringify([refused, state]), new RegExp(TOKEN));
  assert.equal(state.status, "running");
});

test("a lock whose process is gone is stale and is taken over", async (t) => {
  const { lock } = await setUp(t);
  const control = await controlServer(t, "old");
  await lock.claim(info("old", control.port, await deadPid()), TOKEN);
  assert.deepEqual(await lock.claim(info("new", 1), OTHER_TOKEN), { ok: true });
});

test("a live pid whose control port answers with another instanceId is a reused pid, so the lock is stale", async (t) => {
  const { lock } = await setUp(t);
  const imposter = await controlServer(t, "someone-else");
  await lock.claim(info("old", imposter.port), TOKEN);
  assert.deepEqual(await lock.claim(info("new", 1), OTHER_TOKEN), { ok: true });
});

test("a live pid whose control port answers with something that isn't JSON isn't a listener: the lock is stale", async (t) => {
  const { lock } = await setUp(t);
  const other = createServer((_request, response) => void response.end("<html>not a listener</html>"));
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  t.after(() => {
    other.closeAllConnections();
    return new Promise<void>((resolve) => other.close(() => resolve()));
  });
  await lock.claim(info("old", (other.address() as AddressInfo).port), TOKEN); // process.pid: alive
  assert.deepEqual(await lock.claim(info("new", 1), OTHER_TOKEN), { ok: true });
});

test("an unreadable lock file (a crash mid-write) is stale", async (t) => {
  const { lock, dir } = await setUp(t);
  await writeFile(join(dir, "listener.lock"), "{not json");
  assert.deepEqual(await lock.claim(info("new", 1), TOKEN), { ok: true });
});

test("starts racing each other: exactly one wins", async (t) => {
  for (let round = 0; round < 10; round++) {
    const { lock } = await setUp(t);
    const controls = await Promise.all([controlServer(t, "one"), controlServer(t, "two"), controlServer(t, "three")]);
    const results = await Promise.all(
      controls.map((control, i) => lock.claim(info(["one", "two", "three"][i] ?? "", control.port), TOKEN)),
    );
    assert.equal(results.filter((result) => result.ok).length, 1, `round ${round}: ${JSON.stringify(results)}`);
  }
});

test("release removes only this listener's lock", async (t) => {
  const { lock } = await setUp(t);
  const control = await controlServer(t, "one");
  await lock.claim(info("one", control.port), TOKEN);
  await lock.release(info("two", control.port));
  assert.equal((await lock.readState()).status, "running");
  await lock.release(info("one", control.port));
  assert.equal((await lock.readState()).status, "stopped");
});

test("activity is merged, kept across restarts, and read back with the state", async (t) => {
  const { lock } = await setUp(t);
  assert.deepEqual(await lock.readState(), { status: "stopped", activity: {} });
  await lock.recordActivity({ lastEventAt: "2026-12-02T01:00:00.000Z" });
  const error = { at: "2026-12-02T01:01:00.000Z", message: "no signing secret for research-bot" };
  await lock.recordActivity({ lastError: error });
  assert.deepEqual(await lock.readState(), { status: "stopped", activity: { lastEventAt: "2026-12-02T01:00:00.000Z", lastError: error } });
});

test("20 activity records at once all land, with no temp file left behind", async (t) => {
  const { lock, dir } = await setUp(t);
  await Promise.all(Array.from({ length: 20 }, (_, i) => lock.recordActivity({ lastEventAt: `event ${i}` })));
  const { activity } = await lock.readState();
  assert.match(activity.lastEventAt ?? "", /^event \d+$/);
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(dir), ["listener.json"]);
});

test("concurrent records never lose one another: a lastError survives 20 lastEventAt writes at once", async (t) => {
  const { lock } = await setUp(t);
  const error = { at: "2026-12-02T01:00:00.000Z", message: "bad signature" };
  await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => lock.recordActivity({ lastEventAt: `event ${i}` })),
    lock.recordActivity({ lastError: error }),
    ...Array.from({ length: 10 }, (_, i) => lock.recordActivity({ lastEventAt: `event ${i + 10}` })),
  ]);
  const { activity } = await lock.readState();
  assert.deepEqual(activity, { lastEventAt: "event 19", lastError: error }, "applied in order, nothing lost");
});

test("a failed activity write rejects, and the next one still lands", async (t) => {
  const { lock, dir } = await setUp(t);
  const { chmod } = await import("node:fs/promises");
  await lock.recordActivity({ lastEventAt: "first" });
  await chmod(dir, 0o500);
  await assert.rejects(lock.recordActivity({ lastEventAt: "blocked" }));
  await chmod(dir, 0o700);
  await lock.recordActivity({ lastEventAt: "after" });
  assert.equal((await lock.readState()).activity.lastEventAt, "after");
});

test("stopHolder asks over the control port with the lock's token, and the holder's release is a clean stop", async (t) => {
  const { lock } = await setUp(t);
  let holder: ListenerInfo | undefined;
  const control = await controlServer(t, "one", async (token) => {
    if (token === TOKEN && holder) await lock.release(holder);
  });
  holder = info("one", control.port);
  await lock.claim(holder, TOKEN);
  assert.deepEqual(await lock.stopHolder(holder, signal), { status: "stopped" });
  assert.deepEqual(control.stops, [TOKEN]);
  assert.deepEqual(await lock.claim(info("two", 1), OTHER_TOKEN), { ok: true });
});

test("a holder that doesn't stop in time is killed and its lock taken over", async (t) => {
  const { lock, debug } = await setUp(t, 300);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = once(child, "exit"); // attached now: the kill may land before the test awaits it
  t.after(() => void child.kill("SIGKILL"));
  const control = await controlServer(t, "stuck");
  const holder = info("stuck", control.port, child.pid);
  await lock.claim(holder, TOKEN);
  assert.deepEqual(await lock.stopHolder(holder, signal), { status: "killed" });
  await exited;
  assert.equal((await lock.readState()).status, "stopped");
  debug.assertNoSecrets([TOKEN]);
});

test("a holder whose pid now belongs to something else is never killed: its lock is just stale", async (t) => {
  const { lock } = await setUp(t, 300);
  // A live process of this user that isn't a listener: it has the pid, but no control port answers for it.
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => void unrelated.kill("SIGKILL"));
  const control = await controlServer(t, "gone");
  const holder = info("gone", control.port, unrelated.pid);
  await lock.claim(holder, TOKEN);
  // The listener's control server answered at claim time; now it has gone and the pid is someone else's.
  const deadPort = await controlServer(t, "someone-else");
  assert.deepEqual(await lock.stopHolder({ ...holder, controlPort: deadPort.port }, signal), { status: "stopped" });
  assert.equal(unrelated.exitCode, null, "the unrelated process is still running");
  assert.equal(unrelated.signalCode, null);
  assert.equal((await lock.readState()).status, "stopped");
});

// A process that accepts connections on its port but never answers: a hung listener.
async function hungListener(t: { after(fn: () => Promise<void> | void): void }) {
  const child = spawn(process.execPath, [
    "-e",
    "const s = require('node:net').createServer(() => {}); s.listen(0, '127.0.0.1', () => console.log(s.address().port))",
  ]);
  const exited = once(child, "exit");
  t.after(() => void child.kill("SIGKILL"));
  const [line] = (await once(child.stdout, "data")) as [Buffer];
  return { child, exited, port: Number(line.toString().trim()) };
}

test("a hung holder (port open, no answer) still counts as running: a plain claim is refused", async (t) => {
  const { lock } = await setUp(t);
  const hung = await hungListener(t);
  await lock.claim(info("hung", hung.port, hung.child.pid), TOKEN);
  const second = await lock.claim(info("two", 1), OTHER_TOKEN);
  assert.equal(second.ok, false);
});

test("a hung holder that ignores the stop request is killed after the wait", async (t) => {
  const { lock } = await setUp(t, 300);
  const hung = await hungListener(t);
  const holder = info("hung", hung.port, hung.child.pid);
  await lock.claim(holder, TOKEN);
  assert.deepEqual(await lock.stopHolder(holder, signal), { status: "killed" });
  await hung.exited;
  assert.equal((await lock.readState()).status, "stopped");
});

test("a live pid whose control port refuses connections isn't a listener: the lock is stale", async (t) => {
  const { lock } = await setUp(t);
  const closed = await controlServer(t, "x");
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => void unrelated.kill("SIGKILL"));
  const freed = createServer();
  freed.listen(0, "127.0.0.1");
  await once(freed, "listening");
  const freedPort = (freed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => freed.close(() => resolve())); // nothing listens there now
  await lock.claim(info("old", freedPort, unrelated.pid), TOKEN);
  assert.deepEqual(await lock.claim(info("new", closed.port), OTHER_TOKEN), { ok: true });
});

async function freedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("the probe asks 127.0.0.1 exactly: a control server bound only to ::1 isn't found, so its lock is stale", async (t) => {
  const { lock } = await setUp(t);
  const v6 = createServer((_request, response) => void response.end(JSON.stringify({ instanceId: "v6" })));
  const listening = await new Promise<boolean>((resolve) => {
    v6.once("error", () => resolve(false));
    v6.listen(0, "::1", () => resolve(true));
  });
  if (!listening) return t.skip("no IPv6 loopback on this machine");
  t.after(() => new Promise<void>((resolve) => v6.close(() => resolve())));
  await lock.claim(info("v6", (v6.address() as AddressInfo).port), TOKEN);
  assert.deepEqual(await lock.claim(info("next", 1), OTHER_TOKEN), { ok: true });
});

test("stopping a holder whose pid is gone is a clean stop, and its lock is removed", async (t) => {
  const { lock } = await setUp(t, 300);
  const holder = info("gone", await freedPort(), await deadPid());
  await lock.claim(holder, TOKEN);
  assert.deepEqual(await lock.stopHolder(holder, signal), { status: "stopped" });
  assert.equal((await lock.readState()).status, "stopped");
});

test("stopping a holder whose port now refuses connections never kills the live pid: the lock is stale", async (t) => {
  const { lock } = await setUp(t, 300);
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => void unrelated.kill("SIGKILL"));
  // Claimed while a control server answered for it; by stop time nothing listens on that port.
  const control = await controlServer(t, "old");
  await lock.claim(info("old", control.port, unrelated.pid), TOKEN);
  const holder = info("old", await freedPort(), unrelated.pid);
  assert.deepEqual(await lock.stopHolder(holder, signal), { status: "stopped" });
  assert.equal(unrelated.exitCode, null, "still running");
  assert.equal(unrelated.signalCode, null);
});
