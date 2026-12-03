// What listen status shows: whether a listener runs, what it last did, and each agent set up here with its
// unread count. Reads only this machine; no sign-in.
// damaged: the agent's signing secret is missing while a listener runs, so every event for it is refused.
// While stopped, no secret is the normal state (setup saves one only when a listener runs), so never damaged.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox, UnreadableAgent } from "../../ports/agent-inbox.ts";
import type { ListenerActivity, ListenerInfo, ListenerLock } from "../../ports/listener-lock.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { signingSecretName } from "../signing-secret-name.ts";

export type ListenStatusPorts = {
  inbox: Pick<AgentInbox, "readAgents" | "countUnreadEvents">;
  lock: Pick<ListenerLock, "readState">;
  signingSecrets: Pick<SecretStore, "read">;
};

export type AgentStatus = { agent: Agent; unread: number; damaged: boolean };

export type ListenStatus =
  | { status: "running"; listener: ListenerInfo; activity: ListenerActivity; agents: AgentStatus[]; unreadable: UnreadableAgent[] }
  | { status: "stopped"; activity: ListenerActivity; agents: AgentStatus[]; unreadable: UnreadableAgent[] };

export async function listenStatus(ports: ListenStatusPorts, signal: AbortSignal): Promise<ListenStatus> {
  const [state, { agents, unreadable }] = await Promise.all([ports.lock.readState(), ports.inbox.readAgents(signal)]);
  const counted: AgentStatus[] = [];
  for (const agent of agents) {
    const unread = await ports.inbox.countUnreadEvents(agent.id, signal);
    const damaged = state.status === "running" && (await ports.signingSecrets.read(signingSecretName(agent.id), signal)) === undefined;
    counted.push({ agent, unread, damaged });
  }
  return { ...state, agents: counted, unreadable };
}
