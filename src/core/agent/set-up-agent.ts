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
import { errorMessage, isAbortError, UNEXPECTED_ERROR } from "../caught-error.ts";
import { hookUrl } from "../listener-address.ts";
import { signingSecretName } from "../signing-secret-name.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";
import { findAgent } from "./find-agent.ts";

export type SetUpAgentPorts = {
  api: Pick<InbotsApi, "listWorkspaces" | "listAgents" | "setWebhook" | "rotateAgentKey">;
  secrets: Pick<SecretStore, "read">; // the CLI sign-in, which setup never writes
  signingSecrets: Pick<SecretStore, "write">; // always credentials.json, never the picker
  inbox: Pick<AgentInbox, "saveAgent">;
  lock: Pick<ListenerLock, "readState">;
  debug: DebugLog;
};

export type SetUpAgentRequest = { agentId: string; newKey: boolean };

// step names where it broke, so the message can say what was and wasn't changed. agent is there once the
// find has found it, so the message can name it.
export type SetUpAgentOutcome =
  // listenerUrl: the running listener's public URL, there when webhook is on, so the command can name it.
  | { status: "set_up"; agent: Agent; webhook: "on" | "listener_not_running"; listenerUrl?: string; apiKey?: string }
  | { status: "not_signed_in" }
  | { status: "sign_in_unreadable"; reason: string }
  // find: in none of the user's workspaces. webhook, new_key: deleted on the server since the find.
  | { status: "not_found"; step: "find" }
  | { status: "not_found"; step: "webhook" | "new_key"; agent: Agent }
  | { status: "archived"; agent: Agent } // archived on the dashboard; restore it there first
  | { status: "refused"; step: "webhook" | "new_key"; agent: Agent; message: string } // a 400: archived since the find, or a bad URL
  // The inbox or the signing secret couldn't be written; reason is plain words, never a path. A rerun is safe;
  // with the secret unsaved, the listener answers 500 (secret_missing) to this agent's events, so Inbots
  // retries them and the dashboard shows them failing at its URL until setup runs again.
  | { status: "not_saved"; step: "inbox" | "secret"; agent: Agent; reason: string }
  // Only with newKey: the request may have reached the server, so the old key may be dead and the new one lost.
  | { status: "key_outcome_unknown"; agent: Agent }
  | { status: "failed"; step: "find"; failure: ApiFailure }
  | { status: "failed"; step: "webhook" | "new_key"; agent: Agent; failure: ApiFailure };

// Node's fs messages carry the file's path ("EACCES: permission denied, open '/Users/…'"), which a user
// shouldn't read. The code says enough; the full message goes to debug.
const WRITE_ERROR_WORDS: Record<string, string> = {
  EACCES: "permission denied",
  EPERM: "permission denied",
  ENOSPC: "the disk is full",
  EROFS: "the disk is read-only",
};

export async function setUpAgent(ports: SetUpAgentPorts, request: SetUpAgentRequest, signal: AbortSignal): Promise<SetUpAgentOutcome> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { status: "not_signed_in" };
  if (stored.status === "unreadable") return { status: "sign_in_unreadable", reason: stored.reason };
  const { token } = stored.signIn;

  const found = await findAgent(ports.api, token, request.agentId, signal);
  if (found.status === "failed") return { status: "failed", step: "find", failure: found.failure };
  if (found.status === "not_found") {
    ports.debug("agent.not_found", { agent_id: request.agentId });
    return { status: "not_found", step: "find" };
  }
  if (found.status === "archived") return found;
  const { agent } = found;
  ports.debug("agent.found", { agent_id: agent.id, workspace_id: agent.workspace.id });

  const inboxSaved = await saved(ports, agent, "inbox", () => ports.inbox.saveAgent(agent, signal));
  if (inboxSaved !== undefined) return inboxSaved;

  // saveAgent before readState: a listener that claims the lock after this read loads its agents after the
  // save, so it turns this webhook on itself. Swapping the two would let an agent fall between them.
  let webhook: "on" | "listener_not_running" = "listener_not_running";
  let listenerUrl: string | undefined;
  const listener = await ports.lock.readState();
  if (listener.status === "running") {
    const set = await ports.api.setWebhook(token, agent.workspace, agent.id, hookUrl(listener.listener.url, agent.id), signal);
    if (!set.ok) return { status: "failed", step: "webhook", agent, failure: set.failure };
    if (set.data.status === "not_found") return { status: "not_found", step: "webhook", agent };
    if (set.data.status === "refused") return { status: "refused", step: "webhook", agent, message: set.data.message };
    const { secret } = set.data;
    const secretSaved = await saved(ports, agent, "secret", () => ports.signingSecrets.write(signingSecretName(agent.id), secret, signal));
    if (secretSaved !== undefined) return secretSaved;
    webhook = "on";
    listenerUrl = listener.listener.url;
  }

  ports.debug("agent.set_up", { workspace_id: agent.workspace.id, agent_id: agent.id, webhook, new_key: request.newKey });
  const setUp = { status: "set_up", agent, webhook, ...(listenerUrl === undefined ? {} : { listenerUrl }) } as const;
  if (!request.newKey) return setUp;

  const issued = await ports.api.rotateAgentKey(token, agent.workspace, agent.id, signal);
  if (!issued.ok) {
    return issued.failure.type === "outcome_unknown"
      ? { status: "key_outcome_unknown", agent }
      : { status: "failed", step: "new_key", agent, failure: issued.failure };
  }
  if (issued.data.status === "not_found") return { status: "not_found", step: "new_key", agent };
  if (issued.data.status === "refused") return { status: "refused", step: "new_key", agent, message: issued.data.message };
  return { ...setUp, apiKey: issued.data.apiKey };
}

/** A local write that failed is not_saved with a plain reason; Ctrl-C still rejects with AbortError. */
async function saved(
  ports: Pick<SetUpAgentPorts, "debug">,
  agent: Agent,
  step: "inbox" | "secret",
  write: () => Promise<unknown>,
): Promise<Extract<SetUpAgentOutcome, { status: "not_saved" }> | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    if (isAbortError(error)) throw error;
    const message = errorMessage(error);
    // An adapter that wraps the fs error keeps it as the cause, so a full disk still says so.
    const code = codeOf(error) ?? (error instanceof Error ? codeOf(error.cause) : undefined);
    ports.debug("agent.not_saved", { agent_id: agent.id, step, code: code ?? "none", message });
    // Never the message: an adapter's own messages name the file too.
    return { status: "not_saved", step, agent, reason: code === undefined ? UNEXPECTED_ERROR : (WRITE_ERROR_WORDS[code] ?? code) };
  }
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}
