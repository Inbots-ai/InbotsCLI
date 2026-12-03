import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { MAX_EVENT_BYTES, startHookServer } from "../../../src/adapters/driving/http/hook-server.ts";
import type { ReceivedEvent, ReceiveResult } from "../../../src/core/networking/receive-event.ts";
import type { Agent } from "../../../src/ports/agent.ts";
import { fakeDebugLog } from "../../support/fake-debug-log.ts";

const AGENT = { id: "a1", username: "writer" } as Agent;

async function started(onEvent: (event: ReceivedEvent) => Promise<ReceiveResult>, debug = fakeDebugLog()) {
  const server = await startHookServer({ debug: debug.log }, 0, onEvent);
  assert.ok(server.ok);
  return { server, debug, url: (path: string) => `http://127.0.0.1:${server.port}${path}` };
}

function postChunked(port: number, path: string, chunks: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST" }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test("each receive result maps to its HTTP status and a status-only JSON body", async () => {
  const cases: [ReceiveResult, number][] = [
    [{ status: "accepted", agent: AGENT }, 200],
    [{ status: "duplicate", agent: AGENT }, 200],
    [{ status: "unknown_agent" }, 404],
    [{ status: "agent_unreadable" }, 500],
    [{ status: "secret_missing", agent: AGENT }, 500],
    [{ status: "bad_signature", agent: AGENT }, 401],
  ];
  for (const [result, code] of cases) {
    const { server, url } = await started(async () => result);
    const response = await fetch(url("/hooks/a1"), { method: "POST", body: "{}" });
    assert.equal(response.status, code, result.status);
    assert.deepEqual(await response.json(), { status: result.status });
    await server.close();
  }
});

test("core gets the exact raw body and the signature header", async () => {
  const seen: ReceivedEvent[] = [];
  const { server, url } = await started(async (event) => (seen.push(event), { status: "accepted", agent: AGENT }));
  const body = '{"b": "é",  "x":1}';
  await fetch(url("/hooks/a1"), { method: "POST", body, headers: { "x-signature-256": "sha256=abc" } });
  await fetch(url("/hooks/a1"), { method: "POST", body: "" });
  assert.deepEqual(seen, [
    { agentId: "a1", body, signature: "sha256=abc" },
    { agentId: "a1", body: "", signature: undefined },
  ]);
  await server.close();
});

test("a core failure answers 500 error without the error's text", async () => {
  const { server, url } = await started(async () => {
    throw new Error("disk full at /Users/x/.inbots/agents");
  });
  const response = await fetch(url("/hooks/a1"), { method: "POST", body: "{}" });
  assert.equal(response.status, 500);
  assert.equal(await response.text(), '{"status":"error"}');
  await server.close();
});

test("a declared body over 64 KiB is refused with 413 and core isn't called; exactly 64 KiB is accepted", async () => {
  let calls = 0;
  const { server, url } = await started(async () => (calls++, { status: "accepted", agent: AGENT }));
  const over = await fetch(url("/hooks/a1"), { method: "POST", body: "x".repeat(MAX_EVENT_BYTES + 1) });
  assert.equal(over.status, 413);
  assert.deepEqual(await over.json(), { status: "too_large" });
  assert.equal(calls, 0);
  const exact = await fetch(url("/hooks/a1"), { method: "POST", body: "x".repeat(MAX_EVENT_BYTES) });
  assert.equal(exact.status, 200);
  assert.equal(calls, 1);
  await server.close();
});

test("a chunked body that grows past 64 KiB is refused with 413 and core isn't called", async () => {
  let calls = 0;
  const { server } = await started(async () => (calls++, { status: "accepted", agent: AGENT }));
  const half = "x".repeat(MAX_EVENT_BYTES / 2);
  assert.equal(await postChunked(server.port, "/hooks/a1", [half, half, "x"]), 413);
  assert.equal(calls, 0);
  await server.close();
});

test("a wrong method gives 405 with Allow: POST, and any other path gives 404", async () => {
  const { server, url } = await started(async () => ({ status: "accepted", agent: AGENT }));
  const get = await fetch(url("/hooks/a1"));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  for (const path of ["/", "/hooks/", "/hooks/a/b", "/hooks/..%2F", "/hooks/a%20b", "/listener"]) {
    const response = await fetch(url(path), { method: "POST", body: "{}" });
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  await server.close();
});

test("a second server on the same port reports port_in_use", async () => {
  const { server } = await started(async () => ({ status: "accepted", agent: AGENT }));
  assert.deepEqual(await startHookServer({ debug: fakeDebugLog().log }, server.port, async () => ({ status: "unknown_agent" })), {
    ok: false,
    type: "port_in_use",
  });
  await server.close();
});

test("it binds 127.0.0.1 only, so ::1 on the same port gets no answer from it", async () => {
  const { server } = await started(async () => ({ status: "accepted", agent: AGENT }));
  await assert.rejects(fetch(`http://[::1]:${server.port}/hooks/a1`, { method: "POST", body: "{}" }));
  await server.close();
});

test("close waits for an event in flight, and its client still gets the answer", async () => {
  let finish!: () => void;
  let arrived!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const { server, url } = await started(
    () =>
      new Promise((resolve) => {
        arrived();
        finish = () => resolve({ status: "accepted", agent: AGENT });
      }),
  );
  const response = fetch(url("/hooks/a1"), { method: "POST", body: "{}" });
  await reached;
  let closed = false;
  const closing = server.close().then(() => (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false);
  finish();
  assert.equal((await response).status, 200);
  await closing;
});

test("the debug lines carry no body and no signature", async () => {
  const debug = fakeDebugLog();
  const { server, url } = await started(async () => ({ status: "accepted", agent: AGENT }), debug);
  const body = '{"secret-body":"hello-body"}';
  const signature = "sha256=deadbeefcafe";
  await fetch(url("/hooks/a1"), { method: "POST", body, headers: { "x-signature-256": signature } });
  await (await fetch(url("/nope"))).body?.cancel();
  await server.close();
  assert.deepEqual(debug.events, [
    { event: "http.hook", fields: { agent_id: "a1", result: "accepted", http: 200 } },
    { event: "http.hook_refused", fields: { why: "path", http: 404 } },
  ]);
  debug.assertNoSecrets([body, signature, "hello-body"]);
});
