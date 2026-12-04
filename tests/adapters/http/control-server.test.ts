import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startControlServer } from "../../../src/adapters/driving/http/control-server.ts";
import { createFileListenerLock } from "../../../src/adapters/driven/file-listener-lock.ts";
import type { ListenerInfo } from "../../../src/ports/listener-lock.ts";
import { fakeDebugLog } from "../../support/fake-debug-log.ts";

const TOKEN = "a".repeat(64);

async function started(debug = fakeDebugLog()) {
  let stops = 0;
  const server = await startControlServer({ debug: debug.log }, { instanceId: "i-1", stopToken: TOKEN, onStop: () => stops++ });
  return { server, debug, stops: () => stops, url: (path: string) => `http://127.0.0.1:${server.port}${path}` };
}

async function status(url: string, init?: RequestInit): Promise<number> {
  const response = await fetch(url, init);
  await response.body?.cancel();
  return response.status;
}

test("GET /listener answers with the instanceId", async () => {
  const { server, url } = await started();
  const response = await fetch(url("/listener"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { instanceId: "i-1" });
  await server.close();
});

test("the right stop token answers 202 and calls onStop once, even across two requests", async () => {
  const { server, url, stops } = await started();
  const stop = { method: "POST", headers: { "inbots-stop-token": TOKEN } };
  assert.equal(await status(url("/listener/stop"), stop), 202);
  assert.equal(await status(url("/listener/stop"), stop), 202);
  assert.equal(stops(), 1);
  await server.close();
});

test("a wrong, missing or different-length token answers 403 and doesn't stop", async () => {
  const { server, url, stops } = await started();
  for (const headers of [{ "inbots-stop-token": "b".repeat(64) }, {}, { "inbots-stop-token": "a" }] as Record<string, string>[]) {
    assert.equal(await status(url("/listener/stop"), { method: "POST", headers }), 403);
  }
  assert.equal(stops(), 0);
  await server.close();
});

test("other methods and paths answer 404", async () => {
  const { server, url } = await started();
  assert.equal(await status(url("/listener/stop")), 404);
  assert.equal(await status(url("/listener"), { method: "POST" }), 404);
  assert.equal(await status(url("/other")), 404);
  await server.close();
});

test("it binds 127.0.0.1 on an OS-picked port and returns that port", async () => {
  const { server } = await started();
  assert.ok(server.port > 0);
  assert.equal(await status(`http://127.0.0.1:${server.port}/listener`), 200);
  await assert.rejects(fetch(`http://[::1]:${server.port}/listener`));
  await server.close();
});

test("the real file lock sees it as alive and stops it through it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbots-control-"));
  const lock = createFileListenerLock({ dir, debug: fakeDebugLog().log, stopWaitMs: 2000 });
  let listener!: ListenerInfo;
  const server = await startControlServer(
    { debug: fakeDebugLog().log },
    { instanceId: "i-1", stopToken: TOKEN, onStop: () => void lock.release(listener) },
  );
  listener = { instanceId: "i-1", pid: process.pid, port: 1, controlPort: server.port, url: "https://x", startedAt: new Date().toISOString() };
  assert.deepEqual(await lock.claim(listener, TOKEN), { ok: true });
  assert.equal((await lock.readState()).status, "running");
  assert.deepEqual(await lock.stopHolder(listener, AbortSignal.timeout(5000)), { status: "stopped" });
  assert.equal((await lock.readState()).status, "stopped");
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("the stop token never reaches the debug output", async () => {
  const { server, url, debug } = await started();
  await status(url("/listener/stop"), { method: "POST", headers: { "inbots-stop-token": TOKEN } });
  await status(url("/listener/stop"), { method: "POST", headers: { "inbots-stop-token": "z".repeat(64) } });
  await server.close();
  assert.deepEqual(
    debug.events.map((e) => e.fields),
    [
      { route: "stop", http: 202 },
      { route: "stop", http: 403 },
    ],
  );
  debug.assertNoSecrets([TOKEN, "z".repeat(64)]);
});
