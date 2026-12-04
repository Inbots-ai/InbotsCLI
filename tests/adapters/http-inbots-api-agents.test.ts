// The agent and delivery calls of http-inbots-api, against fake-inbots-server. The sign-in, workspace and
// createAgent calls are in http-inbots-api.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHttpInbotsApi } from "../../src/adapters/driven/http-inbots-api.ts";
import type { InbotsApi } from "../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { startFakeInbots, type FakeReply, type FakeRoutes } from "../support/fake-inbots-server.ts";

const TOKEN = "inb_cli_0123456789abcdef";
const AGENT_KEY = "inb_agent_fedcba9876543210";
const SIGNING_SECRET = "whsec_0123456789abcdef0123456789abcdef";
const NEW_KEY = "inb_agent_new_00112233445566";
const WORKSPACE = { id: "w1", name: "Research" };
const SERVER_AGENT = { id: "a1", username: "research-bot", description: null, webhookUrl: null, avatarMark: null, createdAt: "2026-12-01T00:00:00Z" };
const AGENT = { id: "a1", username: "research-bot", description: null, workspace: WORKSPACE, webhookUrl: null };

const ok = (data: unknown, status = 200): FakeReply => ({ status, body: { success: true, data } });
const errorReply = (status: number, error: string): FakeReply => ({ status, body: { success: false, error } });
const signal = () => new AbortController().signal;

async function withApi(routes: FakeRoutes, use: (api: InbotsApi, server: Awaited<ReturnType<typeof startFakeInbots>>) => Promise<void>, requestTimeoutMs?: number) {
  const server = await startFakeInbots(routes);
  const debug = fakeDebugLog();
  try {
    await use(createHttpInbotsApi({ baseUrl: server.baseUrl, userAgent: "inbots-cli/test", debug: debug.log, requestTimeoutMs }), server);
    debug.assertNoSecrets([TOKEN, AGENT_KEY, SIGNING_SECRET, NEW_KEY]);
  } finally {
    await server.close();
  }
}

const HOOK = "https://abc.ngrok.app/hooks/a1";
const CLEAR_PATH = `/api/agents/a1/webhook?ifUrl=${encodeURIComponent(HOOK)}`;

test("each agent call uses its ROUTES row, with the agent or delivery id in the path", async () => {
  await withApi(
    {
      "GET /api/agents": () => ok([]),
      "PUT /api/agents/a1/webhook": () => ok({ url: HOOK, secret: SIGNING_SECRET }),
      [`DELETE ${CLEAR_PATH}`]: () => ok({ cleared: true }),
      "POST /api/agents/a1/rotate-key": () => ok({ ...SERVER_AGENT, apiKey: NEW_KEY }),
      "POST /api/deliveries/d1/delivered": () => ok({ message: "Marked delivered" }),
    },
    async (api, server) => {
      await api.listAgents(TOKEN, WORKSPACE, signal());
      await api.setWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal());
      await api.clearWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal());
      await api.rotateAgentKey(TOKEN, WORKSPACE, "a1", signal());
      await api.markDelivered(AGENT_KEY, "d1", signal());
      assert.deepEqual(
        server.requests.map((request) => `${request.method} ${request.path}`),
        ["GET /api/agents", "PUT /api/agents/a1/webhook", `DELETE ${CLEAR_PATH}`, "POST /api/agents/a1/rotate-key", "POST /api/deliveries/d1/delivered"],
      );
    },
  );
});

test("CLI-token agent calls send the Bearer token and the Inbots-Workspace header; markDelivered sends only the agent key", async () => {
  await withApi(
    {
      "GET /api/agents": () => ok([]),
      "POST /api/deliveries/d1/delivered": () => ok({ message: "Marked delivered" }),
    },
    async (api, server) => {
      await api.listAgents(TOKEN, WORKSPACE, signal());
      await api.markDelivered(AGENT_KEY, "d1", signal());
      const [list, delivered] = server.requests;
      assert.equal(list?.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(list?.headers["inbots-workspace"], "w1");
      assert.equal(delivered?.headers.authorization, `Bearer ${AGENT_KEY}`);
      assert.equal(delivered?.headers["inbots-workspace"], undefined);
    },
  );
});

test("listAgents keeps the port's fields, fills workspace from the one asked about, and a bad item is malformed", async () => {
  const replies = [ok([SERVER_AGENT, { ...SERVER_AGENT, id: "a2", username: "writer", webhookUrl: "https://x/hooks/a2" }]), ok([{ id: "a3" }])];
  await withApi({ "GET /api/agents": () => replies.shift() ?? ok([]) }, async (api) => {
    assert.deepEqual(await api.listAgents(TOKEN, WORKSPACE, signal()), {
      ok: true,
      data: [
        { ...AGENT, archived: false },
        { ...AGENT, id: "a2", username: "writer", webhookUrl: "https://x/hooks/a2", archived: false },
      ],
    });
    const bad = await api.listAgents(TOKEN, WORKSPACE, signal());
    assert.equal(!bad.ok && bad.failure.type, "malformed");
  });
});

test("listAgents marks archived agents rather than dropping them", async () => {
  const archived = { ...SERVER_AGENT, id: "a2", archivedAt: "2026-12-01T10:00:00Z" };
  await withApi({ "GET /api/agents": () => ok([{ ...SERVER_AGENT, archivedAt: null }, archived]) }, async (api) => {
    assert.deepEqual(await api.listAgents(TOKEN, WORKSPACE, signal()), {
      ok: true,
      data: [
        { ...AGENT, archived: false },
        { ...AGENT, id: "a2", archived: true },
      ],
    });
  });
});

test("setWebhook sends {url}; 200 is set with the secret, 400 refused with the server's message, 404 not_found", async () => {
  const replies = [ok({ url: HOOK, secret: SIGNING_SECRET }), errorReply(400, "This agent is archived. Restore it first."), errorReply(404, "Agent not found")];
  await withApi({ "PUT /api/agents/a1/webhook": () => replies.shift() ?? "hang" }, async (api, server) => {
    assert.deepEqual(await api.setWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()), { ok: true, data: { status: "set", secret: SIGNING_SECRET } });
    assert.deepEqual(await api.setWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()), { ok: true, data: { status: "refused", message: "This agent is archived. Restore it first." } });
    assert.deepEqual(await api.setWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()), { ok: true, data: { status: "not_found" } });
    assert.deepEqual(server.requests[0]?.body, { url: HOOK });
    assert.equal(server.requests[0]?.headers["inbots-workspace"], "w1");
  });
});

test("setWebhook with a 200 but no secret is malformed, and the reason holds no secret", async () => {
  await withApi({ "PUT /api/agents/a1/webhook": () => ok({ url: HOOK, secret: "" }) }, async (api) => {
    const result = await api.setWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal());
    assert.equal(!result.ok && result.failure.type, "malformed");
  });
});

test("clearWebhook puts ifUrl in the query; cleared true/false map to cleared/pointed_elsewhere, 404 to not_found", async () => {
  const replies = [ok({ cleared: true }), ok({ cleared: false }), errorReply(404, "Agent not found")];
  await withApi({ [`DELETE ${CLEAR_PATH}`]: () => replies.shift() ?? "hang" }, async (api, server) => {
    assert.deepEqual(await api.clearWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()), { ok: true, data: { status: "cleared" } });
    assert.deepEqual(await api.clearWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()), { ok: true, data: { status: "pointed_elsewhere" } });
    assert.deepEqual(await api.clearWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()), { ok: true, data: { status: "not_found" } });
    assert.equal(server.requests[0]?.body, undefined, "no DELETE body");
  });
});

test("rotateAgentKey: issued from create's shape, 400 refused, 404 not_found; a 5xx, a timeout or an unreadable 2xx is outcome_unknown", async () => {
  const replies: FakeReply[] = [
    ok({ ...SERVER_AGENT, apiKey: NEW_KEY }),
    errorReply(400, "This agent is archived"),
    errorReply(404, "Agent not found"),
    errorReply(502, "Bad gateway"),
    ok({}),
    "hang",
  ];
  await withApi(
    { "POST /api/agents/a1/rotate-key": () => replies.shift() ?? "hang" },
    async (api, server) => {
      assert.deepEqual(await api.rotateAgentKey(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "issued", apiKey: NEW_KEY } });
      assert.deepEqual(await api.rotateAgentKey(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "refused", message: "This agent is archived" } });
      assert.deepEqual(await api.rotateAgentKey(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "not_found" } });
      for (let i = 0; i < 3; i++) {
        const lost = await api.rotateAgentKey(TOKEN, WORKSPACE, "a1", signal());
        assert.equal(!lost.ok && lost.failure.type, "outcome_unknown");
      }
      assert.equal(server.requests.length, 6, "never retried");
      assert.equal(server.requests[0]?.body, undefined, "no body");
    },
    50,
  );
});

test("a 401 on any CLI-token agent call is sign_in_invalid", async () => {
  const unauthorized = () => errorReply(401, "Unauthorized");
  await withApi(
    { "PUT /api/agents/a1/webhook": unauthorized, [`DELETE ${CLEAR_PATH}`]: unauthorized, "POST /api/agents/a1/rotate-key": unauthorized },
    async (api) => {
      for (const result of [
        await api.setWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()),
        await api.clearWebhook(TOKEN, WORKSPACE, "a1", HOOK, signal()),
        await api.rotateAgentKey(TOKEN, WORKSPACE, "a1", signal()),
      ]) {
        assert.equal(!result.ok && result.failure.type, "sign_in_invalid");
      }
    },
  );
});

test("markDelivered: 2xx is marked (a repeat too), 404 not_found, 401 key_rejected rather than sign_in_invalid", async () => {
  const replies = [ok({ message: "Marked delivered" }), errorReply(404, "Delivery not found"), errorReply(401, "Unauthorized")];
  await withApi({ "POST /api/deliveries/d1/delivered": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.markDelivered(AGENT_KEY, "d1", signal()), { ok: true, data: { status: "marked" } });
    assert.deepEqual(await api.markDelivered(AGENT_KEY, "d1", signal()), { ok: true, data: { status: "not_found" } });
    assert.deepEqual(await api.markDelivered(AGENT_KEY, "d1", signal()), { ok: true, data: { status: "key_rejected" } });
  });
});

test("http.response: a mapped answer logs its domain status as result: marked on 200, not_found on 404, key_rejected on 401", async () => {
  const replies = [ok({ message: "Marked delivered" }), errorReply(404, "Delivery not found"), errorReply(401, "Unauthorized")];
  const server = await startFakeInbots({ "POST /api/deliveries/d1/delivered": () => replies.shift() ?? "hang" });
  const debug = fakeDebugLog();
  try {
    const api = createHttpInbotsApi({ baseUrl: server.baseUrl, userAgent: "inbots-cli/test", debug: debug.log });
    for (let i = 0; i < 3; i++) await api.markDelivered(AGENT_KEY, "d1", signal());
    assert.deepEqual(
      debug.events.map((e) => [e.fields.status, e.fields.result]),
      [[200, "marked"], [404, "not_found"], [401, "key_rejected"]],
    );
    debug.assertNoSecrets([AGENT_KEY]);
  } finally {
    await server.close();
  }
});

test("an agent key echoed back in an error is redacted", async () => {
  await withApi({ "POST /api/deliveries/d1/delivered": () => errorReply(403, `key ${AGENT_KEY} forbidden`) }, async (api) => {
    assert.deepEqual(await api.markDelivered(AGENT_KEY, "d1", signal()), { ok: false, failure: { type: "rejected", reason: "HTTP 403: key <redacted> forbidden" } });
  });
});
