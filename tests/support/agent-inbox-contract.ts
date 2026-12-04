// What every AgentInbox must do, run against the fake and folder-agent-inbox (and a SQLite store, should
// one come). A behaviour only one store has, such as tmp/ after a crash, is tested beside that store.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "../../src/ports/agent.ts";
import type { AgentInbox } from "../../src/ports/agent-inbox.ts";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const signal = new AbortController().signal;

export const AGENT: Agent = {
  id: "ag1",
  username: "research-bot",
  description: null,
  workspace: { id: "ws1", name: "Lab" },
  webhookUrl: null,
};
const OTHER: Agent = { ...AGENT, id: "ag2", username: "writer" };

/** makeInbox returns a fresh, empty inbox for every test, and a way to corrupt one saved agent's record. */
export type ContractInbox = { inbox: AgentInbox; breakAgent: (agentId: string) => Promise<void> };

export function agentInboxContract(storeName: string, makeInbox: () => Promise<ContractInbox>): void {
  const it = (name: string, body: (inbox: AgentInbox, breakAgent: ContractInbox["breakAgent"]) => Promise<void>) =>
    test(`${storeName}: ${name}`, async () => {
      const made = await makeInbox();
      await body(made.inbox, made.breakAgent);
    });

  it("readAgents returns what saveAgent saved, once, with the latest fields", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.saveAgent({ ...AGENT, description: "Reads papers" }, signal);
    assert.deepEqual(await inbox.readAgents(signal), { agents: [{ ...AGENT, description: "Reads papers" }], unreadable: [] });
  });

  it("an unreadable agent is listed apart with its id, path and reason; the others are still read", async (inbox, breakAgent) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.saveAgent(OTHER, signal);
    await breakAgent(OTHER.id);
    const read = await inbox.readAgents(signal);
    assert.deepEqual(read.agents, [AGENT]);
    assert.equal(read.unreadable.length, 1);
    const [broken] = read.unreadable;
    assert.equal(broken?.id, OTHER.id);
    assert.match(broken?.path ?? "", new RegExp(`${OTHER.id}.agent\\.json$`));
    assert.ok(broken?.reason, "a reason");
    assert.ok(!broken?.reason.includes(broken.path), "the reason doesn't repeat the path");
  });

  it("readAgent of an unreadable agent throws in plain words with the reason, never the path or a command; the others are still read", async (inbox, breakAgent) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.saveAgent(OTHER, signal);
    await breakAgent(OTHER.id);
    const [broken] = (await inbox.readAgents(signal)).unreadable;
    await assert.rejects(inbox.readAgent(OTHER.id, signal), (error: Error) =>
      error.message === `this agent's settings on this machine are damaged (${broken?.reason})` && !error.message.includes(broken?.path ?? "?"),
    );
    assert.deepEqual(await inbox.readAgent(AGENT.id, signal), AGENT);
  });

  it("saving an unreadable agent again makes it readable", async (inbox, breakAgent) => {
    await inbox.saveAgent(AGENT, signal);
    await breakAgent(AGENT.id);
    await inbox.saveAgent(AGENT, signal);
    assert.deepEqual(await inbox.readAgents(signal), { agents: [AGENT], unreadable: [] });
  });

  it("readAgent returns one saved agent, and undefined for one that isn't set up", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    assert.deepEqual(await inbox.readAgent(AGENT.id, signal), AGENT);
    assert.equal(await inbox.readAgent(OTHER.id, signal), undefined);
  });

  it("resaving an agent keeps its unread events", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.queueEvent(AGENT.id, "k1", "one", signal);
    await inbox.saveAgent(AGENT, signal);
    assert.equal(await inbox.countUnreadEvents(AGENT.id, signal), 1);
  });

  it("an event for an agent that isn't set up is unknown_agent and is not kept", async (inbox) => {
    assert.deepEqual(await inbox.queueEvent("nobody", "k1", "body", signal), { status: "unknown_agent" });
    assert.equal(await inbox.countUnreadEvents("nobody", signal), 0);
  });

  it("the same key twice is a duplicate and is kept once", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    assert.deepEqual(await inbox.queueEvent(AGENT.id, "k1", "body", signal), { status: "queued" });
    assert.deepEqual(await inbox.queueEvent(AGENT.id, "k1", "body", signal), { status: "duplicate" });
    assert.equal(await inbox.countUnreadEvents(AGENT.id, signal), 1);
  });

  it("a key stays a duplicate after its event was taken and deleted", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.queueEvent(AGENT.id, "k1", "body", signal);
    const event = await inbox.takeNextEvent(AGENT.id, signal);
    assert.ok(event);
    await inbox.deleteEvent(event, signal);
    assert.deepEqual(await inbox.queueEvent(AGENT.id, "k1", "body", signal), { status: "duplicate" });
  });

  it("the same key for two agents is queued for each", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.saveAgent(OTHER, signal);
    assert.deepEqual(await inbox.queueEvent(AGENT.id, "k1", "body", signal), { status: "queued" });
    assert.deepEqual(await inbox.queueEvent(OTHER.id, "k1", "body", signal), { status: "queued" });
  });

  it("takeNextEvent hands events out oldest first, then undefined", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    for (const body of ["one", "two", "three"]) await inbox.queueEvent(AGENT.id, body, body, signal);
    const bodies: string[] = [];
    for (let event = await inbox.takeNextEvent(AGENT.id, signal); event; event = await inbox.takeNextEvent(AGENT.id, signal)) {
      assert.equal(event.agentId, AGENT.id);
      bodies.push(event.body);
    }
    assert.deepEqual(bodies, ["one", "two", "three"]);
    assert.equal(await inbox.countUnreadEvents(AGENT.id, signal), 0);
  });

  it("takeNextEvent never returns another agent's events", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.saveAgent(OTHER, signal);
    await inbox.queueEvent(OTHER.id, "k1", "theirs", signal);
    assert.equal(await inbox.takeNextEvent(AGENT.id, signal), undefined);
  });

  it("two readers taking at once never get the same event", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    for (let i = 0; i < 20; i++) await inbox.queueEvent(AGENT.id, `k${i}`, `body${i}`, signal);
    const takeAll = async () => {
      const got: string[] = [];
      for (let e = await inbox.takeNextEvent(AGENT.id, signal); e; e = await inbox.takeNextEvent(AGENT.id, signal)) got.push(e.body);
      return got;
    };
    const [a, b] = await Promise.all([takeAll(), takeAll()]);
    assert.equal(a.length + b.length, 20);
    assert.equal(new Set([...a, ...b]).size, 20);
  });

  it("deleteEvent forgets the event, and deleting twice is fine", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.queueEvent(AGENT.id, "k1", "body", signal);
    const event = await inbox.takeNextEvent(AGENT.id, signal);
    assert.ok(event);
    await inbox.deleteEvent(event, signal);
    await inbox.deleteEvent(event, signal);
    assert.equal(await inbox.requeueStuckEvents(new Date(Date.now() + DAY), signal), 0);
  });

  it("an event taken over 10 minutes ago goes back to the queue, a newer one doesn't", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.queueEvent(AGENT.id, "k1", "body", signal);
    assert.ok(await inbox.takeNextEvent(AGENT.id, signal));
    assert.equal(await inbox.requeueStuckEvents(new Date(Date.now() + 9 * MINUTE), signal), 0);
    assert.equal(await inbox.requeueStuckEvents(new Date(Date.now() + 11 * MINUTE), signal), 1);
    assert.equal((await inbox.takeNextEvent(AGENT.id, signal))?.body, "body");
  });

  it("dedupe keys over 7 days old are deleted, so the key can be queued again", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    await inbox.queueEvent(AGENT.id, "k1", "body", signal);
    assert.equal(await inbox.deleteOldSeen(new Date(Date.now() + 6 * DAY), signal), 0);
    assert.equal(await inbox.deleteOldSeen(new Date(Date.now() + 8 * DAY), signal), 1);
    assert.deepEqual(await inbox.queueEvent(AGENT.id, "k1", "body", signal), { status: "queued" });
  });

  it("finishInterruptedWrites on a clean inbox finds nothing", async (inbox) => {
    await inbox.saveAgent(AGENT, signal);
    assert.equal(await inbox.finishInterruptedWrites(signal), 0);
  });

  it("an aborted signal stops a call", async (inbox) => {
    await assert.rejects(inbox.readAgents(AbortSignal.abort()), { name: "AbortError" });
  });
}
