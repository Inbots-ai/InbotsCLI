// One webhook event for one agent: check it was signed with that agent's secret, then queue it once.
// The checks run in this order so every refusal says why: unknown agent (404), no secret on this machine
// (500, so Inbots retries while the user re-runs setup), bad signature (401). Nothing is queued unless all
// three pass, and the caller answers OK only after the event is queued.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ListenerLock } from "../../ports/listener-lock.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { signingSecretName } from "../signing-secret-name.ts";

export type ReceiveEventPorts = {
  inbox: Pick<AgentInbox, "loadAgent" | "queueEvent">;
  signingSecrets: Pick<SecretStore, "read">; // read on every event (choice 5A), so a re-run setup counts at once
  lock: Pick<ListenerLock, "recordActivity">;
  debug: DebugLog;
};

// body: the raw request body as received; the signature covers exactly these bytes.
export type ReceivedEvent = { agentId: string; body: string; signature: string | undefined };

export type ReceiveResult =
  | { status: "accepted" }
  | { status: "duplicate" } // a retry of an event already queued; answered OK
  | { status: "unknown_agent" }
  | { status: "secret_missing" }
  | { status: "bad_signature" };

export async function receiveEvent(ports: ReceiveEventPorts, event: ReceivedEvent, signal: AbortSignal): Promise<ReceiveResult> {
  try {
    return await check();
  } catch (error) {
    // A throw (a corrupt agent.json, an unreadable credentials.json, a full disk) makes the hook server answer
    // 5xx and Inbots retries, so nothing is lost; noting it keeps listen status from looking healthy meanwhile.
    if (!(error instanceof Error && error.name === "AbortError")) {
      await note({ lastError: `Couldn't take an event for agent ${event.agentId}: ${error instanceof Error ? error.message : String(error)}` });
    }
    throw error;
  }

  async function check(): Promise<ReceiveResult> {
    const agent = await ports.inbox.loadAgent(event.agentId, signal);
    if (agent === undefined) return done({ status: "unknown_agent" });

    const stored = await ports.signingSecrets.read(signingSecretName(agent.id), signal);
    if (stored === undefined) {
      await note({
        lastError: `No signing secret for ${agent.username} on this machine; run inbots agent setup ${agent.username} --workspace ${agent.workspace.id}`,
      });
      return done({ status: "secret_missing" });
    }
    if (!signatureMatches(stored.secret, event.body, event.signature)) {
      await note({ lastError: `An event for ${agent.username} had a bad signature and was refused` });
      return done({ status: "bad_signature" });
    }

    const key = createHash("sha256").update(event.body).digest("hex");
    const queued = await ports.inbox.queueEvent(agent.id, key, event.body, signal);
    // The agent was removed between the two reads: same answer as never set up.
    if (queued.status === "unknown_agent") return done({ status: "unknown_agent" });
    if (queued.status === "duplicate") return done({ status: "duplicate" });
    await note({ lastEventAt: new Date().toISOString() });
    return done({ status: "accepted" });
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
      ports.debug("listen.activity_failed", { reason: error instanceof Error ? error.message : String(error) });
    }
  }
}

// X-Signature-256: "sha256=" + hex HMAC-SHA256 of the body with the agent's secret.
function signatureMatches(secret: string, body: string, header: string | undefined): boolean {
  if (header === undefined || !header.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}
