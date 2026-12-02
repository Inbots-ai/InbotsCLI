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

test("each agent call uses its ROUTES row, with the agent or delivery id in the path", async () => {
  await withApi(
    {
      "GET /api/agents": () => ok([]),
      "GET /api/agents/a1": () => ok(SERVER_AGENT),
      "GET /api/agents/a1/webhook-secret": () => ok({ webhookSecret: SIGNING_SECRET }),
      "PATCH /api/agents/a1": () => ok(SERVER_AGENT),
      "POST /api/agents/a1/api-key": () => ok({ apiKey: NEW_KEY }, 201),
      "POST /api/deliveries/d1/delivered": () => ok({ message: "Marked delivered" }),
    },
    async (api, server) => {
      await api.listAgents(TOKEN, WORKSPACE, signal());
      await api.getAgent(TOKEN, WORKSPACE, "a1", signal());
      await api.getWebhookSecret(TOKEN, WORKSPACE, "a1", signal());
      await api.setAgentWebhook(TOKEN, WORKSPACE, "a1", "https://abc.ngrok.app/hooks/a1", signal());
      await api.issueAgentKey(TOKEN, WORKSPACE, "a1", signal());
      await api.markDelivered(AGENT_KEY, "d1", signal());
      assert.deepEqual(
        server.requests.map((request) => `${request.method} ${request.path}`),
        ["GET /api/agents", "GET /api/agents/a1", "GET /api/agents/a1/webhook-secret", "PATCH /api/agents/a1", "POST /api/agents/a1/api-key", "POST /api/deliveries/d1/delivered"],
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
      data: [AGENT, { ...AGENT, id: "a2", username: "writer", webhookUrl: "https://x/hooks/a2" }],
    });
    const bad = await api.listAgents(TOKEN, WORKSPACE, signal());
    assert.equal(!bad.ok && bad.failure.type, "malformed");
  });
});

test("getAgent: 200 is found with the live webhook URL, 404 is not_found, 401 is sign_in_invalid", async () => {
  const replies = [ok({ ...SERVER_AGENT, webhookUrl: "https://abc/hooks/a1" }), errorReply(404, "Agent not found"), errorReply(401, "Unauthorized")];
  await withApi({ "GET /api/agents/a1": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.getAgent(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "found", agent: { ...AGENT, webhookUrl: "https://abc/hooks/a1" } } });
    assert.deepEqual(await api.getAgent(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "not_found" } });
    const unauthorized = await api.getAgent(TOKEN, WORKSPACE, "a1", signal());
    assert.equal(!unauthorized.ok && unauthorized.failure.type, "sign_in_invalid");
  });
});

test("getWebhookSecret: found, not_set for a null secret, not_found for 404; the secret never reaches a reason or debug line", async () => {
  const replies = [ok({ webhookSecret: SIGNING_SECRET }), ok({ webhookSecret: null }), errorReply(404, "Agent not found")];
  await withApi({ "GET /api/agents/a1/webhook-secret": () => replies.shift() ?? "hang" }, async (api) => {
    assert.deepEqual(await api.getWebhookSecret(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "found", secret: SIGNING_SECRET } });
    assert.deepEqual(await api.getWebhookSecret(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "not_set" } });
    assert.deepEqual(await api.getWebhookSecret(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "not_found" } });
  });
});

test("setAgentWebhook sends only webhookUrl (null turns it off); 2xx is updated and 404 is not_found", async () => {
  const replies = [ok(SERVER_AGENT), ok(SERVER_AGENT), errorReply(404, "Agent not found")];
  await withApi({ "PATCH /api/agents/a1": () => replies.shift() ?? "hang" }, async (api, server) => {
    assert.deepEqual(await api.setAgentWebhook(TOKEN, WORKSPACE, "a1", "https://abc/hooks/a1", signal()), { ok: true, data: { status: "updated" } });
    assert.deepEqual(await api.setAgentWebhook(TOKEN, WORKSPACE, "a1", null, signal()), { ok: true, data: { status: "updated" } });
    assert.deepEqual(await api.setAgentWebhook(TOKEN, WORKSPACE, "a1", null, signal()), { ok: true, data: { status: "not_found" } });
    assert.deepEqual(server.requests.map((request) => request.body), [{ webhookUrl: "https://abc/hooks/a1" }, { webhookUrl: null }, { webhookUrl: null }]);
  });
});

test("issueAgentKey: issued with the new key, 404 not_found; a 5xx, a timeout or an unreadable 2xx is outcome_unknown", async () => {
  const replies: FakeReply[] = [ok({ apiKey: NEW_KEY }, 201), errorReply(404, "Agent not found"), errorReply(502, "Bad gateway"), ok({}, 201), "hang"];
  await withApi(
    { "POST /api/agents/a1/api-key": () => replies.shift() ?? "hang" },
    async (api, server) => {
      assert.deepEqual(await api.issueAgentKey(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "issued", apiKey: NEW_KEY } });
      assert.deepEqual(await api.issueAgentKey(TOKEN, WORKSPACE, "a1", signal()), { ok: true, data: { status: "not_found" } });
      for (let i = 0; i < 3; i++) {
        const lost = await api.issueAgentKey(TOKEN, WORKSPACE, "a1", signal());
        assert.equal(!lost.ok && lost.failure.type, "outcome_unknown");
      }
      assert.equal(server.requests.length, 5, "never retried");
    },
    50,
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

test("an agent key echoed back in an error is redacted", async () => {
  await withApi({ "POST /api/deliveries/d1/delivered": () => errorReply(403, `key ${AGENT_KEY} forbidden`) }, async (api) => {
    assert.deepEqual(await api.markDelivered(AGENT_KEY, "d1", signal()), { ok: false, failure: { type: "rejected", reason: "HTTP 403: key <redacted> forbidden" } });
  });
});
