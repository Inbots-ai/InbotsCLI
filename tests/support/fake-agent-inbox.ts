// Takes AgentInbox's place in core tests: in memory, records its calls and can be told to fail. It passes
// the same contract suite as folder-agent-inbox (tests/unit/fake-agent-inbox.test.ts).
// Like the folder's file times, takenAt and seen are stamped with the real clock (Date.now()), while
// requeueStuckEvents and deleteOldSeen compare with the `now` passed in: pass Date.now() + an age, or use
// mock.timers. A fixed past `now` makes everything look new.
import type { Agent } from "../../src/ports/agent.ts";
import type { AgentInbox, TakenEvent, UnreadableAgent } from "../../src/ports/agent-inbox.ts";

const STUCK_AFTER_MS = 10 * 60 * 1000;
const SEEN_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

export type FakeAgentInbox = AgentInbox & {
  calls: { method: keyof AgentInbox; agentId?: string }[];
  agents: Map<string, Agent>;
  queues: Map<string, { id: string; body: string }[]>;
  taken: Map<string, { event: TakenEvent; takenAt: number }>;
  seen: Map<string, number>; // `${agentId}/${key}` → when first queued
  /** Agents whose agent.json is "broken": listed as unreadable by readAgents, thrown by readAgent. */
  unreadable: Map<string, UnreadableAgent>;
  /** Breaks one agent's file, as a corrupt agent.json would; its queue stays. */
  breakAgent(agentId: string, reason?: string): void;
  /** Set to make every later call of that method throw this error. */
  fail: Partial<Record<keyof AgentInbox, Error>>;
};

export function fakeAgentInbox(initialAgents: Agent[] = []): FakeAgentInbox {
  const calls: FakeAgentInbox["calls"] = [];
  const agents = new Map(initialAgents.map((agent) => [agent.id, agent]));
  const queues = new Map(initialAgents.map((agent) => [agent.id, [] as { id: string; body: string }[]]));
  const taken: FakeAgentInbox["taken"] = new Map();
  const seen: FakeAgentInbox["seen"] = new Map();
  const fail: FakeAgentInbox["fail"] = {};
  const unreadable: FakeAgentInbox["unreadable"] = new Map();
  let nextId = 0;

  function record(method: keyof AgentInbox, signal: AbortSignal, agentId?: string): void {
    calls.push(agentId === undefined ? { method } : { method, agentId });
    signal.throwIfAborted();
    const error = fail[method];
    if (error) throw error;
  }

  return {
    calls,
    agents,
    queues,
    taken,
    seen,
    fail,
    unreadable,
    breakAgent(agentId, reason = "not an agent") {
      agents.delete(agentId);
      unreadable.set(agentId, { id: agentId, path: `/fake/.inbots/agents/${agentId}/agent.json`, reason });
    },
    async readAgents(signal) {
      record("readAgents", signal);
      return { agents: [...agents.values()], unreadable: [...unreadable.values()] };
    },
    async readAgent(agentId, signal) {
      record("readAgent", signal, agentId);
      const broken = unreadable.get(agentId);
      if (broken) throw new Error(`couldn't read ${broken.path} (${broken.reason}); run inbots agent setup ${agentId} --workspace <workspace id from the dashboard>`);
      return agents.get(agentId);
    },
    async saveAgent(agent, signal) {
      record("saveAgent", signal, agent.id);
      unreadable.delete(agent.id);
      agents.set(agent.id, agent);
      if (!queues.has(agent.id)) queues.set(agent.id, []);
    },
    async queueEvent(agentId, key, body, signal) {
      record("queueEvent", signal, agentId);
      const queue = queues.get(agentId);
      if (queue === undefined) return { status: "unknown_agent" };
      if (seen.has(`${agentId}/${key}`)) return { status: "duplicate" };
      seen.set(`${agentId}/${key}`, Date.now());
      queue.push({ id: String(nextId++).padStart(12, "0"), body });
      return { status: "queued" };
    },
    async finishInterruptedWrites(signal) {
      record("finishInterruptedWrites", signal);
      return 0; // nothing in memory is ever half-written
    },
    async requeueStuckEvents(now, signal) {
      record("requeueStuckEvents", signal);
      let count = 0;
      for (const [id, { event, takenAt }] of taken) {
        if (now.getTime() - takenAt <= STUCK_AFTER_MS) continue;
        taken.delete(id);
        const queue = queues.get(event.agentId) ?? [];
        queue.push({ id: event.id, body: event.body });
        queue.sort((a, b) => a.id.localeCompare(b.id));
        count++;
      }
      return count;
    },
    async deleteOldSeen(now, signal) {
      record("deleteOldSeen", signal);
      let count = 0;
      for (const [key, at] of seen) {
        if (now.getTime() - at <= SEEN_KEPT_MS) continue;
        seen.delete(key);
        count++;
      }
      return count;
    },
    async takeNextEvent(agentId, signal) {
      record("takeNextEvent", signal, agentId);
      const next = queues.get(agentId)?.shift();
      if (next === undefined) return undefined;
      const event: TakenEvent = { agentId, id: next.id, body: next.body };
      taken.set(`${agentId}/${next.id}`, { event, takenAt: Date.now() });
      return event;
    },
    async deleteEvent(event, signal) {
      record("deleteEvent", signal, event.agentId);
      taken.delete(`${event.agentId}/${event.id}`);
    },
    async countUnreadEvents(agentId, signal) {
      record("countUnreadEvents", signal, agentId);
      return queues.get(agentId)?.length ?? 0;
    },
  };
}
