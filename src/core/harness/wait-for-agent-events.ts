// What `inbots agent events --wait` runs before dequeueing: block until this agent has a queued event, a
// deadline passes, or a watched process is gone. Generic on purpose: no harness words, no lock, no exit
// codes. A harness's waiter calls it once per wake instead of polling the command, which costs a Node start
// each time.
//
// It never takes an event. Taking stays in dequeueAgentEvents, so --wait changes when the command runs,
// never what it prints or marks.
import type { AgentInbox } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import { isAbortError } from "../caught-error.ts";

const POLL_MS = 1000;

export type WaitForAgentEventsPorts = {
  inbox: Pick<AgentInbox, "readAgent" | "countUnreadEvents">;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>; // rejects with AbortError when the signal fires
  now: () => number; // ms
  isAlive: (pid: number) => boolean;
  debug: DebugLog;
};

// whilePid: stop once this process is gone, so a waiter killed without cleanup can't leave this running.
export type WaitForAgentEventsRequest = { agentId: string; seconds: number; whilePid: number | undefined };

// ready: there is something for dequeueAgentEvents to do, an event or a problem it reports.
export type WaitOutcome = { status: "ready" } | { status: "deadline" } | { status: "pid_gone" };

export async function waitForAgentEvents(
  ports: WaitForAgentEventsPorts,
  request: WaitForAgentEventsRequest,
  signal: AbortSignal,
): Promise<WaitOutcome> {
  // An agent that isn't set up here, or whose agent.json is broken, would wait the whole day with nothing
  // to say. Hand it straight to dequeue, which reports it exactly as the plain command does.
  try {
    if ((await ports.inbox.readAgent(request.agentId, signal)) === undefined) return end("ready", 0);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return end("ready", 0);
  }

  const deadline = ports.now() + request.seconds * 1000;
  for (let polls = 1; ; polls++) {
    // Events first: mail that lands as the watched process dies is still handed over.
    if ((await ports.inbox.countUnreadEvents(request.agentId, signal)) > 0) return end("ready", polls);
    if (request.whilePid !== undefined && !ports.isAlive(request.whilePid)) return end("pid_gone", polls);
    if (ports.now() >= deadline) return end("deadline", polls);
    await ports.sleep(Math.min(POLL_MS, deadline - ports.now()), signal);
  }

  function end(status: WaitOutcome["status"], polls: number): WaitOutcome {
    ports.debug("events.wait_end", { agent_id: request.agentId, status, polls });
    return { status };
  }
}
