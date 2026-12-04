// The agents set up on this machine and each one's queue of unread events. The folder adapter keeps
// ~/.inbots/agents/<id>/{agent.json, queue, seen, tmp, taken}; a SQLite store would implement the same
// interface and pass the same contract suite (tests/support/agent-inbox-contract.ts).
// A disk failure throws an Error whose message is the reason; domain outcomes come back as a status.
import type { Agent } from "./agent.ts";

export interface AgentInbox {
  // A broken agent.json is listed in unreadable, never thrown, so one bad file can't hide the other agents.
  readAgents(signal: AbortSignal): Promise<LocalAgents>;
  // One agent, without reading the others: a broken agent.json elsewhere must not stop this agent's events.
  readAgent(agentId: string, signal: AbortSignal): Promise<Agent | undefined>; // undefined: not set up here
  saveAgent(agent: Agent, signal: AbortSignal): Promise<void>; // creates the empty queue too; safe to repeat
  // key: SHA-256 of the body, computed by core so every store dedupes alike. Atomic per key.
  queueEvent(agentId: string, key: string, body: string, signal: AbortSignal): Promise<QueueEventResult>;
  finishInterruptedWrites(signal: AbortSignal): Promise<number>; // a crash mid-queueEvent: finish them; returns count
  requeueStuckEvents(now: Date, signal: AbortSignal): Promise<number>; // taken over 10 min → back to the queue
  deleteOldSeen(now: Date, signal: AbortSignal): Promise<number>; // dedupe keys over 7 days old
  // Moves the oldest unread event to taken; undefined when the queue is empty. Two readers never get the same one.
  takeNextEvent(agentId: string, signal: AbortSignal): Promise<TakenEvent | undefined>;
  deleteEvent(event: TakenEvent, signal: AbortSignal): Promise<void>; // deletes it from taken; gone already is fine
  countUnreadEvents(agentId: string, signal: AbortSignal): Promise<number>;
}

export type LocalAgents = { agents: Agent[]; unreadable: UnreadableAgent[] };

// path: the file to fix, for the message. reason: why it couldn't be read, without the path.
export type UnreadableAgent = { id: string; path: string; reason: string };

export type QueueEventResult = { status: "queued" } | { status: "duplicate" } | { status: "unknown_agent" };

export type TakenEvent = { agentId: string; id: string; body: string };
