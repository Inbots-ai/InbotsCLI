// Connect one agent to this machine's listener: save its inbox, and if a listener runs, point its webhook
// there and save the signing secret the server returns. With no listener running, the listener's start
// does those two. With newKey, ask for a new API key. Safe to run again.
//
// The new key comes last on purpose: once it is issued the old key is dead, so every step that could fail
// runs first, and a failure before it leaves the agent's current key working.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ApiFailure, InbotsApi } from "../../ports/inbots-api.ts";
import type { ListenerLock } from "../../ports/listener-lock.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { hookUrl } from "../listener-address.ts";
import { signingSecretName } from "../signing-secret-name.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";
import { findAgent, findWorkspace } from "./find-agent.ts";

export type SetUpAgentPorts = {
  api: Pick<InbotsApi, "listWorkspaces" | "listAgents" | "setWebhook" | "rotateAgentKey">;
  secrets: Pick<SecretStore, "read">; // the CLI sign-in, which setup never writes
  signingSecrets: Pick<SecretStore, "write">; // always credentials.json, never the picker
  inbox: Pick<AgentInbox, "saveAgent">;
  lock: Pick<ListenerLock, "readState">;
  debug: DebugLog;
};

export type SetUpAgentRequest = { workspaceId: string; agent: string; newKey: boolean }; // agent: name or id

export type SetUpAgentOutcome =
  | { status: "set_up"; agent: Agent; webhook: "on" | "listener_not_running"; apiKey?: string }
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  | { status: "workspace_not_found" }
  | { status: "not_found" }
  | { status: "archived"; agent: Agent } // archived on the dashboard; restore it there first
  | { status: "refused"; message: string } // a 400 from the server: an agent archived since the list, or a bad URL
  // The inbox or the signing secret couldn't be written. A rerun is safe; with the secret unsaved, the
  // listener answers 500 (secret_missing) to this agent's events, so Inbots retries them and the dashboard
  // shows them failing at its URL until setup runs again.
  | { status: "not_saved"; reason: string }
  // Only with newKey: the request may have reached the server, so the old key may be dead and the new one lost.
  | { status: "key_outcome_unknown"; agent: Agent }
  // step names the server call that broke, so the message can say which one.
  | { status: "failed"; step: "find" | "webhook" | "new_key"; failure: ApiFailure };

export async function setUpAgent(ports: SetUpAgentPorts, request: SetUpAgentRequest, signal: AbortSignal): Promise<SetUpAgentOutcome> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { status: "not_signed_in" };
  if (stored.status === "unreadable") return { status: "sign_in_unreadable", reason: stored.reason };
  const { token } = stored.signIn;

  const workspace = await findWorkspace(ports.api, token, request.workspaceId, signal);
  if (workspace.status === "failed") return { status: "failed", step: "find", failure: workspace.failure };
  if (workspace.status !== "found") return workspace;
  const found = await findAgent(ports.api, token, workspace.workspace, request.agent, signal);
  if (found.status === "failed") return { status: "failed", step: "find", failure: found.failure };
  if (found.status !== "found") return found;
  const { agent } = found;

  const inboxSaved = await saved(() => ports.inbox.saveAgent(agent, signal));
  if (inboxSaved !== undefined) return inboxSaved;

  // saveAgent before readState: a listener that claims the lock after this read loads its agents after the
  // save, so it turns this webhook on itself. Swapping the two would let an agent fall between them.
  let webhook: "on" | "listener_not_running" = "listener_not_running";
  const listener = await ports.lock.readState();
  if (listener.status === "running") {
    const set = await ports.api.setWebhook(token, agent.workspace, agent.id, hookUrl(listener.listener.url, agent.id), signal);
    if (!set.ok) return { status: "failed", step: "webhook", failure: set.failure };
    if (set.data.status !== "set") return set.data;
    const { secret } = set.data;
    const secretSaved = await saved(() => ports.signingSecrets.write(signingSecretName(agent.id), secret, signal));
    if (secretSaved !== undefined) return secretSaved;
    webhook = "on";
  }

  ports.debug("agent.set_up", { workspace_id: agent.workspace.id, agent_id: agent.id, webhook, new_key: request.newKey });
  if (!request.newKey) return { status: "set_up", agent, webhook };

  const issued = await ports.api.rotateAgentKey(token, agent.workspace, agent.id, signal);
  if (!issued.ok) {
    return issued.failure.type === "outcome_unknown"
      ? { status: "key_outcome_unknown", agent }
      : { status: "failed", step: "new_key", failure: issued.failure };
  }
  if (issued.data.status !== "issued") return issued.data;
  return { status: "set_up", agent, webhook, apiKey: issued.data.apiKey };
}

/** A local write that failed is not_saved with its reason; Ctrl-C still rejects with AbortError. */
async function saved(write: () => Promise<unknown>): Promise<{ status: "not_saved"; reason: string } | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { status: "not_saved", reason: error instanceof Error ? error.message : String(error) };
  }
}
