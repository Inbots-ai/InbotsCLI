// What the plugin's hook runs: hand each unread event of one agent to the harness, then mark message events
// delivered on Inbots. Never signs in: the agent is found on this machine only, and marking uses the agent's
// own key.
//
// The order per event is take → show → mark delivered → delete. Showing before marking means a crash can
// show an event twice (it comes back from taken/), but never mark one delivered that nobody saw.
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { InbotsApi } from "../../ports/inbots-api.ts";

export type DequeueAgentEventsPorts = {
  inbox: Pick<AgentInbox, "readAgent" | "takeNextEvent" | "deleteEvent">;
  api: Pick<InbotsApi, "markDelivered">;
  debug: DebugLog;
};

// agentKey: from INBOTS_AGENT_KEY; undefined when it isn't set, and then nothing can be marked.
export type DequeueAgentEventsRequest = { agentId: string; agentKey: string | undefined };

// Each event that was shown but not marked delivered, so the command can warn: the dashboard will show
// those messages stuck at notified.
export type NotMarked = { deliveryId: string; reason: "no_agent_key" | "key_rejected" | "not_found" | "failed"; detail?: string };

// done carries the agent so the command's warnings can name it. damaged: its agent.json can't be read, so
// nothing was taken; reason is the inbox's, in plain words.
export type DequeueAgentEventsOutcome =
  | { status: "done"; agent: Agent; shown: number; notMarked: NotMarked[] }
  | { status: "not_set_up" }
  | { status: "damaged"; reason: string };

/**
 * show writes one line (no newline in it) to the harness and resolves once the write is flushed, or
 * rejects if it fails. A write to a closed pipe doesn't throw at once, so a sync show would let an event be
 * marked delivered that the harness never got.
 */
export async function dequeueAgentEvents(
  ports: DequeueAgentEventsPorts,
  request: DequeueAgentEventsRequest,
  show: (eventLine: string) => Promise<void>,
  signal: AbortSignal,
): Promise<DequeueAgentEventsOutcome> {
  // Only this agent's file: another agent's broken agent.json must not stop this hook.
  let agent: Agent | undefined;
  try {
    agent = await ports.inbox.readAgent(request.agentId, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const reason = error instanceof Error ? error.message : String(error);
    ports.debug("events.damaged", { agent_id: request.agentId, reason });
    return { status: "damaged", reason };
  }
  if (agent === undefined) return { status: "not_set_up" };

  let shown = 0;
  const notMarked: NotMarked[] = [];
  let keyRejected = false;
  for (;;) {
    const event = await ports.inbox.takeNextEvent(request.agentId, signal);
    if (event === undefined) break;
    await show(oneLine(event.body));
    shown++;

    const deliveryId = messageDeliveryId(event.body);
    if (deliveryId !== undefined) {
      if (request.agentKey === undefined || request.agentKey === "") {
        notMarked.push({ deliveryId, reason: "no_agent_key" });
      } else if (keyRejected) {
        // Every later call would fail the same way: one warning, not one per event.
        notMarked.push({ deliveryId, reason: "key_rejected" });
      } else {
        const marked = await ports.api.markDelivered(request.agentKey, deliveryId, signal);
        if (!marked.ok) notMarked.push({ deliveryId, reason: "failed", detail: marked.failure.reason });
        else if (marked.data.status === "key_rejected") {
          keyRejected = true;
          notMarked.push({ deliveryId, reason: "key_rejected" });
        } else if (marked.data.status === "not_found") notMarked.push({ deliveryId, reason: "not_found" });
      }
    }
    await ports.inbox.deleteEvent(event, signal);
  }

  ports.debug("events.dequeued", { agent_id: request.agentId, shown, not_marked: notMarked.length });
  return { status: "done", agent, shown, notMarked };
}

// The harness reads JSON lines, so a pretty-printed body would break its parser. A body that isn't JSON is
// wrapped as {"raw": body}, so every line still parses: it's still shown, and it is never marked.
function oneLine(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body));
  } catch {
    return JSON.stringify({ raw: body });
  }
}

// Only message.created carries a deliveryId the delivered route accepts; task events have their own kind
// of id and only three states, so they are shown and never marked.
function messageDeliveryId(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { event, data } = parsed as { event?: unknown; data?: unknown };
  if (event !== "message.created" || typeof data !== "object" || data === null) return undefined;
  const { deliveryId } = data as { deliveryId?: unknown };
  return typeof deliveryId === "string" && deliveryId !== "" ? deliveryId : undefined;
}
