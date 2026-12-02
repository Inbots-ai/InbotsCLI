import assert from "node:assert/strict";
import { test } from "node:test";
import { listAgents } from "../../src/core/agent/list-agents.ts";
import { CLI_SIGN_IN_SECRET_NAME, encodeCliSignIn } from "../../src/core/stored-cli-sign-in.ts";
import type { Agent } from "../../src/ports/agent.ts";
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";
import { fakeInbotsApi, type InbotsApiScript } from "../support/fake-inbots-api.ts";
import { fakeSecretStore } from "../support/fake-secret-store.ts";

const SIGN_IN = { token: "inb_cli_secret", user: { id: "u1", username: "ada", email: "ada@example.com" } };
const WORKSPACE = { id: "w1", name: "Research" };
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: WORKSPACE, webhookUrl: null };
const WRITER: Agent = { ...BOT, id: "a2", username: "writer" };
const WORKSPACES = [{ ok: true as const, data: [{ id: "w1", name: "Research", role: "owner" as const }] }];

function setUp(script: InbotsApiScript, setUpHere: Agent[] = [], signedIn = true) {
  const api = fakeInbotsApi(script);
  const secrets = fakeSecretStore(signedIn ? { [CLI_SIGN_IN_SECRET_NAME]: encodeCliSignIn(SIGN_IN) } : {});
  const inbox = fakeAgentInbox(setUpHere);
  const debug = fakeDebugLog();
  const run = async () => {
    try {
      return await listAgents({ api, secrets, inbox, debug: debug.log }, "w1", new AbortController().signal);
    } finally {
      debug.assertNoSecrets([SIGN_IN.token]);
    }
  };
  return { api, inbox, run };
}

test("listed: every agent of the workspace by name, each marked set up here or not", async () => {
  const { run } = setUp({ listWorkspaces: WORKSPACES, listAgents: [{ ok: true, data: [BOT, WRITER] }] }, [WRITER]);
  assert.deepEqual(await run(), {
    status: "listed",
    workspace: WORKSPACE,
    agents: [
      { agent: BOT, here: "not_set_up" },
      { agent: WRITER, here: "set_up" },
    ],
    unreadable: [],
  });
});

test("an agent whose agent.json can't be read is marked unreadable, and listed with its path and reason", async () => {
  const { inbox, run } = setUp({ listWorkspaces: WORKSPACES, listAgents: [{ ok: true, data: [BOT, WRITER] }] }, [BOT, WRITER]);
  inbox.breakAgent(WRITER.id, "Unexpected end of JSON input");
  const outcome = await run();
  assert.ok(outcome.status === "listed");
  assert.deepEqual(outcome.agents.map((row) => row.here), ["set_up", "unreadable"]);
  assert.deepEqual(outcome.unreadable, [{ id: WRITER.id, path: `/fake/.inbots/agents/${WRITER.id}/agent.json`, reason: "Unexpected end of JSON input" }]);
});

test("a workspace the user isn't in is workspace_not_found, before any agent call", async () => {
  const { api, run } = setUp({ listWorkspaces: [{ ok: true, data: [] }] });
  assert.deepEqual(await run(), { status: "workspace_not_found" });
  assert.deepEqual(api.calls.map((call) => call.method), ["listWorkspaces"]);
});

test("not signed in calls nothing; an API failure is returned as failed", async () => {
  const signedOut = setUp({}, [], false);
  assert.deepEqual(await signedOut.run(), { status: "not_signed_in" });
  assert.equal(signedOut.api.calls.length, 0);

  const failure = { type: "unavailable" as const, reason: "down" };
  const { run } = setUp({ listWorkspaces: WORKSPACES, listAgents: [{ ok: false, failure }] });
  assert.deepEqual(await run(), { status: "failed", failure });
});

test("archived agents are hidden, and rows never carry the archived flag", async () => {
  const { run } = setUp({ listWorkspaces: WORKSPACES, listAgents: [{ ok: true, data: [{ ...BOT, archived: true }, { ...WRITER, archived: false }] }] });
  const outcome = await run();
  assert.ok(outcome.status === "listed");
  assert.deepEqual(outcome.agents, [{ agent: WRITER, here: "not_set_up" }]);
});
