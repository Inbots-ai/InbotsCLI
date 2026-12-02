// What listen status shows: whether a listener runs, what it last did, and each agent set up here with its
// unread count. Reads only this machine; no sign-in.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { ListenerActivity, ListenerInfo, ListenerLock } from "../../ports/listener-lock.ts";

export type ListenStatusPorts = {
  inbox: Pick<AgentInbox, "loadAgents" | "countUnread">;
  lock: Pick<ListenerLock, "readState">;
};

export type AgentStatus = { agent: Agent; unread: number };

export type ListenStatus =
  | { status: "running"; listener: ListenerInfo; activity: ListenerActivity; agents: AgentStatus[] }
  | { status: "stopped"; activity: ListenerActivity; agents: AgentStatus[] };

export async function listenStatus(ports: ListenStatusPorts, signal: AbortSignal): Promise<ListenStatus> {
  const [state, agents] = await Promise.all([ports.lock.readState(), ports.inbox.loadAgents(signal)]);
  const counted: AgentStatus[] = [];
  for (const agent of agents) counted.push({ agent, unread: await ports.inbox.countUnread(agent.id, signal) });
  return { ...state, agents: counted };
}
