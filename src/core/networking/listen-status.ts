// What listen status shows: whether a listener runs, what it last did, and each agent set up here with its
// unread count. Reads only this machine; no sign-in.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox, UnreadableAgent } from "../../ports/agent-inbox.ts";
import type { ListenerActivity, ListenerInfo, ListenerLock } from "../../ports/listener-lock.ts";

export type ListenStatusPorts = {
  inbox: Pick<AgentInbox, "readAgents" | "countUnreadEvents">;
  lock: Pick<ListenerLock, "readState">;
};

export type AgentStatus = { agent: Agent; unread: number };

export type ListenStatus =
  | { status: "running"; listener: ListenerInfo; activity: ListenerActivity; agents: AgentStatus[]; unreadable: UnreadableAgent[] }
  | { status: "stopped"; activity: ListenerActivity; agents: AgentStatus[]; unreadable: UnreadableAgent[] };

export async function listenStatus(ports: ListenStatusPorts, signal: AbortSignal): Promise<ListenStatus> {
  const [state, { agents, unreadable }] = await Promise.all([ports.lock.readState(), ports.inbox.readAgents(signal)]);
  const counted: AgentStatus[] = [];
  for (const agent of agents) counted.push({ agent, unread: await ports.inbox.countUnreadEvents(agent.id, signal) });
  return { ...state, agents: counted, unreadable };
}
