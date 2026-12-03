// One webhook event for one agent: check it was signed with that agent's secret, then queue it once.
// The checks run in this order so every refusal says why: unknown agent (404), damaged agent.json or no
// secret on this machine (500, so Inbots retries while the user re-runs setup), bad signature (401). Nothing
// is queued unless all three pass, and the caller answers OK only after the event is queued.
// lastError is plain words for listen status: the agent's id, a path or a raw reason goes to debug only.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ListenerLock } from "../../ports/listener-lock.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { signingSecretName } from "../signing-secret-name.ts";

export type ReceiveEventPorts = {
  inbox: Pick<AgentInbox, "readAgent" | "queueEvent">;
  signingSecrets: Pick<SecretStore, "read">; // read on every event (choice 5A), so a re-run setup counts at once
  lock: Pick<ListenerLock, "recordActivity">;
  debug: DebugLog;
};

// body: the raw request body as received; the signature covers exactly these bytes.
export type ReceivedEvent = { agentId: string; body: string; signature: string | undefined };

// The agent comes with every status after the read, so the listener can name it in its output.
export type ReceiveResult =
  | { status: "accepted"; agent: Agent }
  | { status: "duplicate"; agent: Agent } // a retry of an event already queued; answered OK
  | { status: "unknown_agent" }
  | { status: "agent_unreadable" } // agent.json is damaged; answered 5xx so Inbots retries
  | { status: "secret_missing"; agent: Agent }
  | { status: "bad_signature"; agent: Agent };

export async function receiveEvent(ports: ReceiveEventPorts, event: ReceivedEvent, signal: AbortSignal): Promise<ReceiveResult> {
  let agent: Agent | undefined;
  try {
    return await check();
  } catch (error) {
    // A throw (an unreadable credentials.json, a full disk) makes the hook server answer 5xx and Inbots
    // retries, so nothing is lost; noting it keeps listen status from looking healthy meanwhile.
    if (!isAbort(error)) {
      ports.debug("listen.event_failed", { agent_id: event.agentId, reason: reasonOf(error) });
      await note({ lastError: `Couldn't save an event for ${agent?.username ?? "an agent"} on this machine; Inbots will retry` });
    }
    throw error;
  }

  async function check(): Promise<ReceiveResult> {
    try {
      agent = await ports.inbox.readAgent(event.agentId, signal);
    } catch (error) {
      if (isAbort(error)) throw error;
      ports.debug("listen.event_failed", { agent_id: event.agentId, reason: reasonOf(error) });
      await note({ lastError: "An agent's settings on this machine are damaged" });
      return done({ status: "agent_unreadable" });
    }
    if (agent === undefined) return done({ status: "unknown_agent" });

    const stored = await ports.signingSecrets.read(signingSecretName(agent.id), signal);
    if (stored === undefined) {
      await note({ lastError: `${agent.username}'s settings on this machine are damaged` });
      return done({ status: "secret_missing", agent });
    }
    if (!signatureMatches(stored.secret, event.body, event.signature)) {
      await note({ lastError: `An event for ${agent.username} didn't come from Inbots (wrong signature)` });
      return done({ status: "bad_signature", agent });
    }

    const key = createHash("sha256").update(event.body).digest("hex");
    const queued = await ports.inbox.queueEvent(agent.id, key, event.body, signal);
    // The agent was removed between the two reads: same answer as never set up.
    if (queued.status === "unknown_agent") return done({ status: "unknown_agent" });
    if (queued.status === "duplicate") return done({ status: "duplicate", agent });
    await note({ lastEventAt: new Date().toISOString() });
    return done({ status: "accepted", agent });
  }

  function done(result: ReceiveResult): ReceiveResult {
    ports.debug("listen.event", { agent_id: event.agentId, result: result.status });
    return result;
  }

  // Activity is for listen status only. Failing to record it must never refuse an event that is already
  // queued, or Inbots would retry it for nothing.
  async function note(activity: { lastEventAt?: string; lastError?: string }): Promise<void> {
    const at = new Date().toISOString();
    try {
      await ports.lock.recordActivity({
        ...(activity.lastEventAt === undefined ? {} : { lastEventAt: activity.lastEventAt }),
        ...(activity.lastError === undefined ? {} : { lastError: { at, message: activity.lastError } }),
      });
    } catch (error) {
      ports.debug("listen.activity_failed", { reason: reasonOf(error) });
    }
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// X-Signature-256: "sha256=" + hex HMAC-SHA256 of the body with the agent's secret.
function signatureMatches(secret: string, body: string, header: string | undefined): boolean {
  if (header === undefined || !header.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}
