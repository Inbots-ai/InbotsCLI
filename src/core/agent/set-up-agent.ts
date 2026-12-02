// Connect one agent to this machine's listener: save its signing secret and its inbox, turn its webhook on
// if a listener runs, and with newKey ask for a new API key. Safe to run again.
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
  api: Pick<InbotsApi, "listWorkspaces" | "listAgents" | "getWebhookSecret" | "setAgentWebhook" | "issueAgentKey">;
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
  | { status: "secret_not_set" } // the server has no signing secret for it, so the listener couldn't check its events
  | { status: "not_saved"; reason: string } // the secret or the inbox couldn't be written; nothing on the server changed
  // Only with newKey: the request may have reached the server, so the old key may be dead and the new one lost.
  | { status: "key_outcome_unknown"; agent: Agent }
  // step names the server call that broke, so the message can say which one.
  | { status: "failed"; step: "find" | "secret" | "webhook" | "new_key"; failure: ApiFailure };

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

  const secret = await ports.api.getWebhookSecret(token, agent.workspace, agent.id, signal);
  if (!secret.ok) return { status: "failed", step: "secret", failure: secret.failure };
  if (secret.data.status !== "found") return { status: secret.data.status === "not_set" ? "secret_not_set" : "not_found" };
  try {
    await ports.signingSecrets.write(signingSecretName(agent.id), secret.data.secret, signal);
    await ports.inbox.saveAgent(agent, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { status: "not_saved", reason: error instanceof Error ? error.message : String(error) };
  }

  // saveAgent before readState: a listener that claims the lock after this read loads its agents after the
  // save, so it turns this webhook on itself. Swapping the two would let an agent fall between them.
  let webhook: "on" | "listener_not_running" = "listener_not_running";
  const listener = await ports.lock.readState();
  if (listener.status === "running") {
    const updated = await ports.api.setAgentWebhook(token, agent.workspace, agent.id, hookUrl(listener.listener.url, agent.id), signal);
    if (!updated.ok) return { status: "failed", step: "webhook", failure: updated.failure };
    if (updated.data.status === "not_found") return { status: "not_found" };
    webhook = "on";
  }

  ports.debug("agent.set_up", { workspace_id: agent.workspace.id, agent_id: agent.id, webhook, new_key: request.newKey });
  if (!request.newKey) return { status: "set_up", agent, webhook };

  const issued = await ports.api.issueAgentKey(token, agent.workspace, agent.id, signal);
  if (!issued.ok) {
    return issued.failure.type === "outcome_unknown"
      ? { status: "key_outcome_unknown", agent }
      : { status: "failed", step: "new_key", failure: issued.failure };
  }
  if (issued.data.status === "not_found") return { status: "not_found" };
  return { status: "set_up", agent, webhook, apiKey: issued.data.apiKey };
}
