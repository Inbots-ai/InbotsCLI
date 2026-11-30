import assert from "node:assert/strict";
import { test } from "node:test";
import { createHttpInbotsApi } from "../../src/adapters/driven/http-inbots-api.ts";
import type { ApiResult, InbotsApi } from "../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { startFakeInbots, type FakeReply, type FakeRoutes } from "../support/fake-inbots-server.ts";

const TOKEN = "inb_cli_0123456789abcdef";
const DEVICE_CODE = "device-code-0123456789";
const USER_CODE = "WDJB-MJHT";
const EMAIL = "ada@example.com";
const USER_AGENT = "inbots-cli/0.0.0 (darwin; node 26.13.1)";

const START_REPLY: FakeReply = {
  status: 201,
  body: {
    success: true,
    data: { device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: "https://inbots.test/cli", interval: 5, expires_in: 600 },
  },
};
const pollReply = (data: object): FakeReply => ({ status: 200, body: { success: true, data } });
const errorReply = (status: number, error: string): FakeReply => ({ status, body: { success: false, error } });
const APPROVED = { status: "approved", token: TOKEN, expires_at: "2027-02-27T01:50:00.000Z", user: { id: "u1", username: "ada", email: EMAIL } };

/** Runs `use` against a fake server and an adapter pointed at it, then checks no event held a secret. */
async function withApi(routes: FakeRoutes, use: (api: InbotsApi, server: Awaited<ReturnType<typeof startFakeInbots>>, debug: ReturnType<typeof fakeDebugLog>) => Promise<void>, requestTimeoutMs?: number) {
  const server = await startFakeInbots(routes);
  const debug = fakeDebugLog();
  try {
    await use(createHttpInbotsApi({ baseUrl: server.baseUrl, userAgent: USER_AGENT, debug: debug.log, requestTimeoutMs }), server, debug);
    debug.assertNoSecrets([TOKEN, DEVICE_CODE, USER_CODE, EMAIL]);
  } finally {
    await server.close();
  }
}

const signal = () => new AbortController().signal;
const reasonOf = (result: ApiResult<unknown>) => (result.ok ? "" : result.failure.reason);

test("each port method calls the method and path in its ROUTES row (the fake server records them)", async () => {
  await withApi(
    { "POST /api/cli/device": () => START_REPLY, "POST /api/cli/device/token": () => pollReply({ status: "pending" }), "DELETE /api/cli/token": () => pollReply({ revoked: true }) },
    async (api, server) => {
      await api.startDeviceLogin("ada-laptop", signal());
      await api.pollDeviceLogin(DEVICE_CODE, signal());
      await api.revokeCliToken(TOKEN, signal());
      assert.deepEqual(
        server.requests.map((request) => `${request.method} ${request.path}`),
        ["POST /api/cli/device", "POST /api/cli/device/token", "DELETE /api/cli/token"],
      );
    },
  );
});

test("startDeviceLogin posts machineName with the User-Agent, and maps the snake_case fields to the port's", async () => {
  await withApi({ "POST /api/cli/device": () => START_REPLY }, async (api, server) => {
    assert.deepEqual(await api.startDeviceLogin("ada-laptop", signal()), {
      ok: true,
      data: { deviceCode: DEVICE_CODE, userCode: USER_CODE, verificationUri: "https://inbots.test/cli", intervalSeconds: 5, expiresInSeconds: 600 },
    });
    const [request] = server.requests;
    assert.deepEqual(request?.body, { machineName: "ada-laptop" });
    assert.equal(request?.headers["user-agent"], USER_AGENT);
    assert.equal(request?.headers["content-type"], "application/json");
  });
});

test("poll maps pending, expired and approved, and an unknown status such as slow_down is malformed", async () => {
  const replies = [pollReply({ status: "pending" }), pollReply({ status: "expired" }), pollReply(APPROVED), pollReply({ status: "slow_down" })];
  await withApi({ "POST /api/cli/device/token": () => replies.shift() ?? "hang" }, async (api, server) => {
    assert.deepEqual(await api.pollDeviceLogin(DEVICE_CODE, signal()), { ok: true, data: { status: "pending" } });
    assert.deepEqual(await api.pollDeviceLogin(DEVICE_CODE, signal()), { ok: true, data: { status: "expired" } });
    assert.deepEqual(await api.pollDeviceLogin(DEVICE_CODE, signal()), {
      ok: true,
      data: { status: "approved", signIn: { token: TOKEN, user: { id: "u1", username: "ada", email: EMAIL } } },
    });
    const unknown = await api.pollDeviceLogin(DEVICE_CODE, signal());
    assert.equal(!unknown.ok && unknown.failure.type, "malformed");
    assert.deepEqual(server.requests[0]?.body, { device_code: DEVICE_CODE });
  });
});

test("poll 404 and 409 become cannot_continue with the server's error", async () => {
  const replies = [errorReply(404, "Unknown device code"), errorReply(409, "This login was already completed")];
  await withApi({ "POST /api/cli/device/token": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.pollDeviceLogin(DEVICE_CODE, signal()), { ok: true, data: { status: "cannot_continue", reason: "Unknown device code" } });
    assert.deepEqual(await api.pollDeviceLogin(DEVICE_CODE, signal()), {
      ok: true,
      data: { status: "cannot_continue", reason: "This login was already completed" },
    });
  });
});

test("revoke sends the Bearer token; 200 is revoked and 401 is already_invalid", async () => {
  const replies = [pollReply({ revoked: true }), errorReply(401, "This CLI token was revoked")];
  await withApi({ "DELETE /api/cli/token": () => replies.shift() ?? "hang" }, async (api, server) => {
    assert.deepEqual(await api.revokeCliToken(TOKEN, signal()), { ok: true, data: { status: "revoked" } });
    assert.deepEqual(await api.revokeCliToken(TOKEN, signal()), { ok: true, data: { status: "already_invalid" } });
    assert.equal(server.requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(server.requests[0]?.body, undefined);
  });
});

test("a 5xx, a refused connection, and a request hung past requestTimeoutMs are all unavailable", async () => {
  await withApi(
    { "POST /api/cli/device": () => errorReply(500, "Internal server error"), "POST /api/cli/device/token": () => "hang" },
    async (api) => {
      const serverError = await api.startDeviceLogin("ada-laptop", signal());
      assert.deepEqual(serverError, { ok: false, failure: { type: "unavailable", reason: "POST /api/cli/device answered HTTP 500: Internal server error" } });
      const hung = await api.pollDeviceLogin(DEVICE_CODE, signal());
      assert.equal(!hung.ok && hung.failure.type, "unavailable");
      assert.match(reasonOf(hung), /didn't answer within 0\.05 s$/);
    },
    50,
  );
  // Nothing listens on a closed server's port.
  const closed = await startFakeInbots({});
  await closed.close();
  const refused = await createHttpInbotsApi({ baseUrl: closed.baseUrl, userAgent: USER_AGENT, debug: () => {} }).startDeviceLogin("ada-laptop", signal());
  assert.equal(!refused.ok && refused.failure.type, "unavailable");
  assert.match(reasonOf(refused), /^couldn't reach 127\.0\.0\.1:\d+ \(ECONNREFUSED\)$/);
});

test('any other 4xx is rejected with "HTTP <code>: <error>", and a body outside the envelope is malformed', async () => {
  const replies: FakeReply[] = [errorReply(400, "machineName: Too big"), { status: 400, rawBody: "<html>Bad Request</html>" }, { status: 201, body: { success: true, data: { device_code: 1 } } }];
  await withApi({ "POST /api/cli/device": () => replies.shift() ?? "hang", "DELETE /api/cli/token": () => errorReply(403, "Forbidden") }, async (api) => {
    assert.deepEqual(await api.startDeviceLogin("x".repeat(65), signal()), { ok: false, failure: { type: "rejected", reason: "HTTP 400: machineName: Too big" } });
    const notEnvelope = await api.startDeviceLogin("ada-laptop", signal());
    assert.equal(!notEnvelope.ok && notEnvelope.failure.type, "malformed");
    const wrongShape = await api.startDeviceLogin("ada-laptop", signal());
    assert.equal(!wrongShape.ok && wrongShape.failure.type, "malformed");
    assert.deepEqual(await api.revokeCliToken(TOKEN, signal()), { ok: false, failure: { type: "rejected", reason: "HTTP 403: Forbidden" } });
  });
});

test("an abort rejects with AbortError instead of returning a result", async () => {
  await withApi({ "POST /api/cli/device/token": () => "hang" }, async (api, _server, debug) => {
    const controller = new AbortController();
    const polled = api.pollDeviceLogin(DEVICE_CODE, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(polled, { name: "AbortError" });
    assert.deepEqual(debug.events, []);
  });
});

test("no reason ever contains the token or the device code", async () => {
  // A server that echoes the token in its error, on every status the adapter turns into a reason.
  const replies = [errorReply(400, `bad token ${TOKEN}`), errorReply(500, `boom ${TOKEN}`)];
  await withApi({ "DELETE /api/cli/token": () => replies.shift() ?? "hang" }, async (api) => {
    for (let i = 0; i < 2; i++) {
      const result = await api.revokeCliToken(TOKEN, signal());
      assert.equal(result.ok, false);
      assert.ok(!reasonOf(result).includes(TOKEN), reasonOf(result).replaceAll(TOKEN, "<leaked>"));
    }
  });
  await withApi({ "POST /api/cli/device/token": () => errorReply(400, `bad device_code ${DEVICE_CODE}`) }, async (api) => {
    const result = await api.pollDeviceLogin(DEVICE_CODE, signal());
    assert.deepEqual(result, { ok: false, failure: { type: "rejected", reason: "HTTP 400: bad device_code <redacted>" } });
  });
});

test("http.response: every request emits one http.response with method, path, status, ms and result", async () => {
  await withApi({ "POST /api/cli/device": () => START_REPLY, "DELETE /api/cli/token": () => errorReply(403, "Forbidden") }, async (api, _server, debug) => {
    await api.startDeviceLogin("ada-laptop", signal());
    await api.revokeCliToken(TOKEN, signal());
    assert.equal(debug.events.length, 2);
    const [started, revoked] = debug.events;
    assert.equal(typeof started?.fields.ms, "number");
    assert.deepEqual({ ...started, fields: { ...started?.fields, ms: 0 } }, {
      event: "http.response",
      fields: { method: "POST", path: "/api/cli/device", status: 201, ms: 0, result: "ok" },
    });
    assert.deepEqual({ ...revoked?.fields, ms: 0 }, { method: "DELETE", path: "/api/cli/token", status: 403, ms: 0, result: "rejected", reason: "HTTP 403: Forbidden" });
  });
});
