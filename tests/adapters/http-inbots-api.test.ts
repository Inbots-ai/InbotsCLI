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
    {
      "POST /api/cli/device": () => START_REPLY,
      "POST /api/cli/device/token": () => pollReply({ status: "pending" }),
      "DELETE /api/cli/token": () => pollReply({ revoked: true }),
      "GET /api/workspaces": () => pollReply([]),
      "POST /api/agents": () => errorReply(409, "Username already taken"),
    },
    async (api, server) => {
      await api.startDeviceLogin("ada-laptop", signal());
      await api.pollDeviceLogin(DEVICE_CODE, signal());
      await api.revokeCliToken(TOKEN, signal());
      await api.listWorkspaces(TOKEN, signal());
      await api.createAgent(TOKEN, { workspaceId: "w1", username: "bot" }, signal());
      assert.deepEqual(
        server.requests.map((request) => `${request.method} ${request.path}`),
        ["POST /api/cli/device", "POST /api/cli/device/token", "DELETE /api/cli/token", "GET /api/workspaces", "POST /api/agents"],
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

const API_KEY = "agt_0123456789abcdefsecret";
const WORKSPACE_ID = "cmxworkspace0001";
const CREATE = { workspaceId: WORKSPACE_ID, username: "research-bot", description: "Reads papers" };
const AGENT_201: FakeReply = {
  status: 201,
  body: {
    success: true,
    data: {
      id: "cmxagent0001", username: "research-bot", description: "Reads papers", avatarMark: null, avatarColor: null,
      webhookUrl: null, archivedAt: null, createdAt: "2026-11-30T06:00:00.000Z", updatedAt: "2026-11-30T06:00:00.000Z", apiKey: API_KEY,
    },
  },
};

/** Like withApi, but also checks that the agent key never reached the debug log. */
async function withAgentApi(routes: FakeRoutes, use: Parameters<typeof withApi>[1], requestTimeoutMs?: number) {
  await withApi(routes, async (api, server, debug) => {
    await use(api, server, debug);
    debug.assertNoSecrets([API_KEY]);
  }, requestTimeoutMs);
}

test("listWorkspaces sends GET /api/workspaces with the Bearer token and no body or workspace header", async () => {
  await withApi({ "GET /api/workspaces": () => pollReply([]) }, async (api, server) => {
    assert.deepEqual(await api.listWorkspaces(TOKEN, signal()), { ok: true, data: [] });
    const [request] = server.requests;
    assert.equal(request?.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request?.headers["inbots-workspace"], undefined);
    assert.equal(request?.body, undefined);
  });
});

test("listWorkspaces keeps only id, name and role in the server's order; any other role is malformed", async () => {
  const replies = [
    pollReply([
      { id: "w1", name: "Personal", role: "owner", createdAt: "2026-11-30" },
      { id: "w2", name: "Research", role: "member" },
    ]),
    pollReply([{ id: "w3", name: "Odd", role: "admin" }]),
  ];
  await withApi({ "GET /api/workspaces": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.listWorkspaces(TOKEN, signal()), {
      ok: true,
      data: [
        { id: "w1", name: "Personal", role: "owner" },
        { id: "w2", name: "Research", role: "member" },
      ],
    });
    const odd = await api.listWorkspaces(TOKEN, signal());
    assert.equal(!odd.ok && odd.failure.type, "malformed");
  });
});

test("listWorkspaces: 401 is sign_in_invalid, a 5xx is unavailable, and another 4xx is rejected", async () => {
  const replies = [errorReply(401, "This CLI token has expired"), errorReply(503, "Down"), errorReply(403, "Forbidden")];
  await withApi({ "GET /api/workspaces": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.listWorkspaces(TOKEN, signal()), {
      ok: false,
      failure: { type: "sign_in_invalid", reason: "HTTP 401: This CLI token has expired" },
    });
    const down = await api.listWorkspaces(TOKEN, signal());
    assert.equal(!down.ok && down.failure.type, "unavailable");
    assert.deepEqual(await api.listWorkspaces(TOKEN, signal()), { ok: false, failure: { type: "rejected", reason: "HTTP 403: Forbidden" } });
  });
});

test("createAgent posts username and description with the Inbots-Workspace header, never webhookUrl or workspaceId", async () => {
  await withAgentApi({ "POST /api/agents": () => AGENT_201 }, async (api, server) => {
    await api.createAgent(TOKEN, CREATE, signal());
    await api.createAgent(TOKEN, { workspaceId: WORKSPACE_ID, username: "quiet-bot" }, signal());
    const [withDescription, without] = server.requests;
    assert.equal(withDescription?.headers["inbots-workspace"], WORKSPACE_ID);
    assert.equal(withDescription?.headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(withDescription?.body, { username: "research-bot", description: "Reads papers" });
    assert.deepEqual(without?.body, { username: "quiet-bot" });
  });
});

test("createAgent 201 is created with only the port's fields; the dashboard's extra fields are dropped", async () => {
  await withAgentApi({ "POST /api/agents": () => AGENT_201 }, async (api) => {
    assert.deepEqual(await api.createAgent(TOKEN, CREATE, signal()), {
      ok: true,
      data: { status: "created", agent: { id: "cmxagent0001", username: "research-bot", description: "Reads papers", apiKey: API_KEY } },
    });
  });
});

test("createAgent maps 400 to invalid, 404 to workspace_not_found and 409 to name_taken with the server's message", async () => {
  const replies = [
    errorReply(400, "username: lowercase letters, numbers, - and _ only"),
    errorReply(400, "A workspace can have 10 agents. Archive one to add another."),
    errorReply(404, "Workspace not found"),
    errorReply(409, "Username already taken"),
  ];
  await withAgentApi({ "POST /api/agents": () => replies.shift() ?? "hang" }, async (api) => {
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await api.createAgent(TOKEN, CREATE, signal()));
    assert.deepEqual(answers, [
      { ok: true, data: { status: "invalid", message: "username: lowercase letters, numbers, - and _ only" } },
      { ok: true, data: { status: "invalid", message: "A workspace can have 10 agents. Archive one to add another." } },
      { ok: true, data: { status: "workspace_not_found", message: "Workspace not found" } },
      { ok: true, data: { status: "name_taken", message: "Username already taken" } },
    ]);
  });
});

test("createAgent: 401 is sign_in_invalid, another 4xx is rejected, and a 4xx outside the envelope is malformed", async () => {
  const replies: FakeReply[] = [errorReply(401, "Invalid CLI token"), errorReply(403, "Forbidden"), { status: 400, rawBody: "<html>" }];
  await withAgentApi({ "POST /api/agents": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.createAgent(TOKEN, CREATE, signal()), { ok: false, failure: { type: "sign_in_invalid", reason: "HTTP 401: Invalid CLI token" } });
    assert.deepEqual(await api.createAgent(TOKEN, CREATE, signal()), { ok: false, failure: { type: "rejected", reason: "HTTP 403: Forbidden" } });
    const html = await api.createAgent(TOKEN, CREATE, signal());
    assert.equal(!html.ok && html.failure.type, "malformed");
  });
});

test("createAgent: once the request may have reached the server, a 5xx, a timeout or an unreadable 2xx is outcome_unknown", async () => {
  const replies: FakeReply[] = [errorReply(502, "Bad gateway"), { status: 201, rawBody: "{\"success\":true" }, { status: 201, body: { success: true, data: { id: "x" } } }, "hang"];
  await withAgentApi(
    { "POST /api/agents": () => replies.shift() ?? "hang" },
    async (api) => {
      assert.deepEqual(await api.createAgent(TOKEN, CREATE, signal()), {
        ok: false,
        failure: { type: "outcome_unknown", reason: "POST /api/agents answered HTTP 502: Bad gateway" },
      });
      for (let i = 0; i < 2; i++) {
        const unreadable = await api.createAgent(TOKEN, CREATE, signal());
        assert.equal(!unreadable.ok && unreadable.failure.type, "outcome_unknown");
      }
      const hung = await api.createAgent(TOKEN, CREATE, signal());
      assert.equal(!hung.ok && hung.failure.type, "outcome_unknown");
      assert.match(reasonOf(hung), /didn't answer within 0\.05 s$/);
    },
    50,
  );
});

test("createAgent: a refused connection never sent anything, so it is unavailable", async () => {
  const closed = await startFakeInbots({});
  await closed.close();
  const refused = await createHttpInbotsApi({ baseUrl: closed.baseUrl, userAgent: USER_AGENT, debug: () => {} }).createAgent(TOKEN, CREATE, signal());
  assert.equal(!refused.ok && refused.failure.type, "unavailable");
  assert.match(reasonOf(refused), /\(ECONNREFUSED\)$/);
});

test("createAgent: Ctrl-C before sending throws AbortError; after sending it is outcome_unknown \"cancelled\"", async () => {
  await withAgentApi({ "POST /api/agents": () => "hang" }, async (api, server) => {
    const before = new AbortController();
    before.abort();
    await assert.rejects(api.createAgent(TOKEN, CREATE, before.signal), { name: "AbortError" });
    assert.equal(server.requests.length, 0);

    const after = new AbortController();
    const pending = api.createAgent(TOKEN, CREATE, after.signal);
    setTimeout(() => after.abort(), 20);
    assert.deepEqual(await pending, { ok: false, failure: { type: "outcome_unknown", reason: "cancelled" } });
    assert.equal(server.requests.length, 1);
  });
});

test("createAgent: a server that echoes the token in an error gets it redacted, and is sent exactly once", async () => {
  await withAgentApi({ "POST /api/agents": () => errorReply(403, `token ${TOKEN} not allowed`) }, async (api, server) => {
    assert.deepEqual(await api.createAgent(TOKEN, CREATE, signal()), {
      ok: false,
      failure: { type: "rejected", reason: "HTTP 403: token <redacted> not allowed" },
    });
    assert.equal(server.requests.length, 1);
  });
});
