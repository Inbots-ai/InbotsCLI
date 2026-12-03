import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgent, type CreateAgentOutcome } from "../../src/core/agent/create-agent.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../src/core/stored-cli-sign-in.ts";
import type { AgentCreation, ApiFailure, ApiResult, CreateAgentRequest, Workspace } from "../../src/ports/inbots-api.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type ScriptedAnswer } from "../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const SIGN_IN = { token: "inb_cli_secret", user: { id: "u1", username: "ada", email: "ada@example.com" } };
const API_KEY = "inb_agent_key_0123456789";
const REQUEST: CreateAgentRequest = { workspaceId: "ws1", username: "research-bot", description: "Reads papers" };
const AGENT = { id: "ag1", username: "research-bot", description: "Reads papers", apiKey: API_KEY };

const created: ApiResult<AgentCreation> = { ok: true, data: { status: "created", agent: AGENT } };
const fail = (type: ApiFailure["type"]): ApiResult<never> => ({ ok: false, failure: { type, reason: `${type} reason` } });

const WORKSPACES = [{ id: "ws1", name: "Research", role: "owner" as const }];

function setUp(answers: ScriptedAnswer<AgentCreation>[], stored: string | null = encodeCliSignIn(SIGN_IN), workspaces: ScriptedAnswer<Workspace[]> = { ok: true, data: WORKSPACES }) {
  const api = fakeInbotsApi({ listWorkspaces: [workspaces], createAgent: answers });
  const secrets = fakeSecretStore(stored === null ? {} : { [CLI_SIGN_IN_SECRET_NAME]: stored });
  const debug = fakeDebugLog();
  const run = async (signal = new AbortController().signal): Promise<CreateAgentOutcome> => {
    try {
      return await createAgent({ api, secrets, debug: debug.log }, REQUEST, signal);
    } finally {
      debug.assertNoSecrets([API_KEY, SIGN_IN.token]);
      // Harmit: the CLI stores nothing about agents, so only the sign-in is ever read.
      assert.ok(secrets.calls.every((call) => call.method === "read"), `secret store calls: ${JSON.stringify(secrets.calls)}`);
    }
  };
  return { api, debug, run };
}

test("created returns the agent with its key and the workspace with its name, after the workspace lookup and one create", async () => {
  const { api, debug, run } = setUp([created]);
  assert.deepEqual(await run(), { status: "created", agent: AGENT, workspace: { id: "ws1", name: "Research" } });
  assert.deepEqual(api.calls, [
    { method: "listWorkspaces", argument: SIGN_IN.token },
    { method: "createAgent", argument: JSON.stringify(REQUEST) },
  ]);
  assert.deepEqual(debug.events, [{ event: "agent.created", fields: { workspace_id: "ws1", agent_id: "ag1" } }]);
});

test("invalid and name_taken pass the server's message through as is", async () => {
  for (const status of ["invalid", "name_taken"] as const) {
    const message = `${status}: the server's words`;
    const { run } = setUp([{ ok: true, data: { status, message } }]);
    assert.deepEqual(await run(), { status, message });
  }
});

test("a workspace the user isn't in is workspace_not_found before any create; the server saying so is the same outcome", async () => {
  const before = setUp([created], undefined, { ok: true, data: [] });
  assert.deepEqual(await before.run(), { status: "workspace_not_found" });
  assert.deepEqual(before.api.calls.map((call) => call.method), ["listWorkspaces"]);
  const byServer = setUp([{ ok: true, data: { status: "workspace_not_found", message: "Workspace not found" } }]);
  assert.deepEqual(await byServer.run(), { status: "workspace_not_found" });
});

test("a failed workspace lookup is failed, and the create is never sent", async () => {
  const failure = { type: "unavailable" as const, reason: "down" };
  const { api, run } = setUp([created], undefined, { ok: false, failure });
  assert.deepEqual(await run(), { status: "failed", failure });
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces"]);
});

test("every API failure, outcome_unknown included, is returned after exactly one call: create is never retried", async () => {
  for (const type of ["unavailable", "outcome_unknown", "sign_in_invalid", "rejected", "malformed"] as const) {
    const { api, debug, run } = setUp([fail(type), created]);
    assert.deepEqual(await run(), { status: "failed", failure: { type, reason: `${type} reason` } });
    assert.equal(api.calls.filter((call) => call.method === "createAgent").length, 1, type);
    assert.deepEqual(debug.events, [], type);
  }
});

test("nothing stored returns not_signed_in without calling the API", async () => {
  const { api, run } = setUp([], null);
  assert.deepEqual(await run(), { status: "not_signed_in" });
  assert.deepEqual(api.calls, []);
});

test("a stored value this CLI didn't write returns sign_in_unreadable without calling the API", async () => {
  const { api, run } = setUp([], "not json");
  const outcome = await run();
  assert.equal(outcome.status, "sign_in_unreadable");
  assert.deepEqual(api.calls, []);
});

test("a secret store read that throws returns sign_in_unreadable with the store's reason", async () => {
  const api = fakeInbotsApi({});
  const secrets = fakeSecretStore();
  secrets.fail.read = new Error("Can't reach the system keychain (no Secret Service found).");
  const debug = fakeDebugLog();
  assert.deepEqual(await createAgent({ api, secrets, debug: debug.log }, REQUEST, new AbortController().signal), {
    status: "sign_in_unreadable",
    reason: "Can't reach the system keychain (no Secret Service found).",
  });
  assert.deepEqual(api.calls, []);
});

test("Ctrl-C before the request goes out rejects with AbortError and sends nothing", async () => {
  const { api, run } = setUp([created]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(run(controller.signal), { name: "AbortError" });
  assert.ok(!api.calls.some((call) => call.method === "createAgent"));
});
