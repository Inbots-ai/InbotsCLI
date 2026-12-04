// What listen status shows: whether a listener runs, what it last did, and each agent set up here with its
// unread count. Reads only this machine; no sign-in.
// damaged: the agent's signing secret is missing while a listener runs, so every event for it is refused.
// While stopped, no secret is the normal state (setup saves one only when a listener runs), so never damaged.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox, UnreadableAgent } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ListenerActivity, ListenerInfo, ListenerLock } from "../../ports/listener-lock.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { errorMessage, isAbortError } from "../caught-error.ts";
import { signingSecretName } from "../signing-secret-name.ts";

export type ListenStatusPorts = {
  inbox: Pick<AgentInbox, "readAgents" | "countUnreadEvents">;
  lock: Pick<ListenerLock, "readState">;
  signingSecrets: Pick<SecretStore, "read">;
  debug: DebugLog;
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
    const damaged = state.status === "running" && !(await hasSecret(agent));
    counted.push({ agent, unread, damaged });
  }
  return { ...state, agents: counted, unreadable };

  // An unreadable credentials.json refuses every event for the agent, so it's damaged too; it must never stop
  // status itself, which is where the user looks to find out why.
  async function hasSecret(agent: Agent): Promise<boolean> {
    try {
      return (await ports.signingSecrets.read(signingSecretName(agent.id), signal)) !== undefined;
    } catch (error) {
      if (isAbortError(error)) throw error;
      ports.debug("listen.status_secret_failed", { agent_id: agent.id, reason: errorMessage(error) });
      return false;
    }
  }
}
