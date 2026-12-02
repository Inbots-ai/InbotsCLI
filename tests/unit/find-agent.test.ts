import assert from "node:assert/strict";
import { test } from "node:test";
import { findAgent } from "../../src/core/agent/find-agent.ts";
import type { Agent } from "../../src/ports/agent.ts";
import { fakeInbotsApi } from "../support/fake-inbots-api.ts";

const WORKSPACE = { id: "w1", name: "Research" };
const BOT: Agent = { id: "a1", username: "research-bot", description: null, workspace: WORKSPACE, webhookUrl: null };
// An agent whose name is another agent's id: the id match must win.
const TRICKY: Agent = { ...BOT, id: "a2", username: "a1" };
const signal = new AbortController().signal;

test("findAgent matches an id before a name, and a name otherwise", async () => {
  const api = fakeInbotsApi({ listAgents: [{ ok: true, data: [TRICKY, BOT] }, { ok: true, data: [TRICKY, BOT] }] });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "a1", signal), { status: "found", agent: BOT });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "research-bot", signal), { status: "found", agent: BOT });
});

test("findAgent: no match is not_found; an API failure is failed", async () => {
  const failure = { type: "unavailable" as const, reason: "down" };
  const api = fakeInbotsApi({ listAgents: [{ ok: true, data: [BOT] }, { ok: false, failure }] });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "nobody", signal), { status: "not_found" });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "a1", signal), { status: "failed", failure });
});

test("findAgent: an archived agent is archived, without the flag on the agent; a live agent's name wins", async () => {
  const archivedBot = { ...BOT, archived: true };
  const liveNamesake = { ...BOT, id: "a3" };
  const api = fakeInbotsApi({
    listAgents: [
      { ok: true, data: [archivedBot] },
      { ok: true, data: [archivedBot] },
      { ok: true, data: [archivedBot, liveNamesake] },
    ],
  });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "a1", signal), { status: "archived", agent: BOT });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "research-bot", signal), { status: "archived", agent: BOT });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "research-bot", signal), { status: "found", agent: liveNamesake });
});

test("findAgent strips archived: false, so a found agent is a plain Agent", async () => {
  const api = fakeInbotsApi({ listAgents: [{ ok: true, data: [{ ...BOT, archived: false }] }] });
  assert.deepEqual(await findAgent(api, "t", WORKSPACE, "a1", signal), { status: "found", agent: BOT });
});
