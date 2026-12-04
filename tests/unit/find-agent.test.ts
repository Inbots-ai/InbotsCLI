import assert from "node:assert/strict";
import { test } from "node:test";
import { findAgent } from "../../src/core/agent/find-agent.ts";
import type { Agent } from "../../src/ports/agent.ts";
import type { Workspace } from "../../src/ports/inbots-api.ts";
import { fakeInbotsApi } from "../support/fake-inbots-api.ts";

const RESEARCH = { id: "w1", name: "Research" };
const OPS = { id: "w2", name: "Ops" };
const WORKSPACES: Workspace[] = [
  { ...RESEARCH, role: "owner" },
  { ...OPS, role: "member" },
];
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: RESEARCH, webhookUrl: null };
const OPS_BOT: Agent = { ...BOT, id: "a9", username: "ops-bot", workspace: OPS };
// An agent whose name is another agent's id: only the id matches.
const TRICKY: Agent = { ...BOT, id: "a2", username: "a1" };
const signal = new AbortController().signal;
const failure = { type: "unavailable" as const, reason: "down" };

test("findAgent looks through the workspaces in order and finds the agent in the second: 1 + 2 calls", async () => {
  const api = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: WORKSPACES }], listAgents: [{ ok: true, data: [BOT] }, { ok: true, data: [OPS_BOT] }] });
  assert.deepEqual(await findAgent(api, "t", "a9", signal), { status: "found", agent: OPS_BOT });
  assert.deepEqual(api.calls.map(({ method, argument }) => `${method} ${argument}`), ["listWorkspaces t", "listAgents w1", "listAgents w2"]);
});

test("findAgent stops at the first workspace that has the agent", async () => {
  const api = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: WORKSPACES }], listAgents: [{ ok: true, data: [BOT] }] });
  assert.deepEqual(await findAgent(api, "t", "a1", signal), { status: "found", agent: BOT });
  assert.equal(api.calls.length, 2);
});

test("findAgent matches by id only, never by name", async () => {
  const api = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: [WORKSPACES[0]!] }], listAgents: [{ ok: true, data: [TRICKY, BOT] }] });
  assert.deepEqual(await findAgent(api, "t", "a1", signal), { status: "found", agent: BOT });
});

test("findAgent: in none of the workspaces, or with no workspaces at all, is not_found", async () => {
  const none = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: WORKSPACES }], listAgents: [{ ok: true, data: [BOT] }, { ok: true, data: [OPS_BOT] }] });
  assert.deepEqual(await findAgent(none, "t", "nobody", signal), { status: "not_found" });
  const empty = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: [] }] });
  assert.deepEqual(await findAgent(empty, "t", "a1", signal), { status: "not_found" });
});

test("findAgent: a workspace whose list fails makes it failed, never not_found, even if a later one would answer", async () => {
  const api = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: WORKSPACES }], listAgents: [{ ok: false, failure }, { ok: true, data: [OPS_BOT] }] });
  assert.deepEqual(await findAgent(api, "t", "a9", signal), { status: "failed", failure });
  assert.equal(api.calls.length, 2, "stops at the failure");
});

test("findAgent: a failed listWorkspaces is failed, with no agent call", async () => {
  const api = fakeInbotsApi({ listWorkspaces: [{ ok: false, failure }] });
  assert.deepEqual(await findAgent(api, "t", "a1", signal), { status: "failed", failure });
  assert.equal(api.calls.length, 1);
});

test("findAgent: an archived agent is archived, and archived: false is stripped, so the agent is a plain Agent", async () => {
  const archived = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: WORKSPACES }], listAgents: [{ ok: true, data: [] }, { ok: true, data: [{ ...OPS_BOT, archived: true }] }] });
  assert.deepEqual(await findAgent(archived, "t", "a9", signal), { status: "archived", agent: OPS_BOT });
  const live = fakeInbotsApi({ listWorkspaces: [{ ok: true, data: WORKSPACES }], listAgents: [{ ok: true, data: [{ ...BOT, archived: false }] }] });
  assert.deepEqual(await findAgent(live, "t", "a1", signal), { status: "found", agent: BOT });
});
