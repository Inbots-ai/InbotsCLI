// inbots listen: receive every set-up agent's events until stopped. Core owns the whole order, and the
// servers are injected (choice 2A, split as cli-lead settled):
//   control server (loopback, OS-picked port) → claim the lock with that port → finish interrupted writes →
//   hook server on --port → webhooks on → clean up every 2 min → wait →
//   webhooks off where still ours → close hook server → close control server → release the lock.
// The control server starts first because the lock records its port; the hook server binds the tunnel port
// only once the lock is ours, so --force has stopped the old listener before the port is needed.
import { randomBytes, randomUUID } from "node:crypto";
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox, LoadedAgents, UnreadableAgent } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { InbotsApi } from "../../ports/inbots-api.ts";
import type { ListenerInfo, ListenerLock } from "../../ports/listener-lock.ts";
import type { SecretStore } from "../../ports/secret-store.ts";
import { hookUrl } from "../listener-address.ts";
import { signingSecretName } from "../signing-secret-name.ts";
import { readCliSignIn } from "../stored-cli-sign-in.ts";
import { receiveEvent, type ReceivedEvent, type ReceiveResult } from "./receive-event.ts";

const CLEAN_UP_EVERY_MS = 2 * 60 * 1000;
// One deadline for all agents' webhook calls, run at once so a slow agent can't starve the others. Not
// the run's signal: turning them off runs after Ctrl-C has fired it.
const WEBHOOKS_TIMEOUT_MS = 15_000;

export type ListenPorts = {
  api: Pick<InbotsApi, "setWebhook" | "clearWebhook">;
  secrets: Pick<SecretStore, "read">; // the CLI sign-in, never written
  // credentials.json: read on every event, written with the secret setWebhook returns at start.
  signingSecrets: Pick<SecretStore, "read" | "write">;
  inbox: Pick<
    AgentInbox,
    "loadAgents" | "loadAgent" | "queueEvent" | "finishInterruptedWrites" | "returnStuckEvents" | "deleteOldSeen"
  >;
  lock: ListenerLock;
  debug: DebugLog;
};

export type ListenServers = {
  // Binds 127.0.0.1 exactly (not ::1 or "localhost") on an OS-picked port: the lock probes that address,
  // so a listener bound elsewhere looks stale. GET /listener answers { instanceId }; POST /listener/stop
  // with the stop token calls onStop.
  startControlServer(control: { instanceId: string; stopToken: string; onStop: () => void }): Promise<RunningServer & { port: number }>;
  // POST /hooks/<agentId> calls onEvent and answers from its result.
  startHookServer(
    port: number,
    onEvent: (event: ReceivedEvent) => Promise<ReceiveResult>,
  ): Promise<({ ok: true } & RunningServer) | { ok: false; type: "port_in_use" }>;
};

export type RunningServer = { close(): Promise<void> };

export type ListenRequest = {
  url: string; // the public tunnel URL
  port: number;
  force: boolean;
  servers: ListenServers;
  onStarted?: (started: { listener: ListenerInfo; webhooks: WebhookChange[] }) => void;
};

// on/off: changed. skipped: at stop, the webhook already points elsewhere (another machine took the agent
// over) or the agent is gone from Inbots, so it's left alone. failed: the call failed, the server refused
// it (an archived agent, a bad URL), or the secret couldn't be saved; reason says why.
// An agent whose agent.json can't be read is always failed: without the file there's no workspace to call with.
export type WebhookChange =
  | { agent: Agent; result: "on" | "off" | "skipped" | "failed"; reason?: string }
  | { unreadable: UnreadableAgent; result: "failed"; reason: string };

export type ListenResult =
  | { ok: true; status: "stopped"; by: "signal" | "stop_request"; webhooks: WebhookChange[] }
  | { ok: false; failure: ListenFailure };

export type ListenFailure =
  | { type: "not_signed_in" }
  | { type: "sign_in_unreadable"; reason: string }
  | { type: "already_running"; holder: ListenerInfo }
  | { type: "port_in_use"; port: number };

export async function listen(ports: ListenPorts, request: ListenRequest, signal: AbortSignal): Promise<ListenResult> {
  const stored = await readCliSignIn(ports.secrets, signal);
  if (stored.status === "not_signed_in") return { ok: false, failure: { type: "not_signed_in" } };
  if (stored.status === "unreadable") return { ok: false, failure: { type: "sign_in_unreadable", reason: stored.reason } };
  const { token } = stored.signIn;

  let cleaning = false; // cleanUp runs never overlap: a slow one just delays the next

  const instanceId = randomUUID();
  const stopToken = randomBytes(32).toString("hex");
  let stopRequested!: () => void;
  const stopRequest = new Promise<void>((resolve) => (stopRequested = resolve));

  const control = await request.servers.startControlServer({ instanceId, stopToken, onStop: () => stopRequested() });
  const listener: ListenerInfo = {
    instanceId,
    pid: process.pid,
    port: request.port,
    controlPort: control.port,
    url: request.url,
    startedAt: new Date().toISOString(),
  };

  // From here on, whatever happens (a throw, Ctrl-C during --force's wait), close both servers, and release
  // the lock if it became ours.
  let claimed = false;
  let hooks: RunningServer | undefined;
  let cleanUpTimer: ReturnType<typeof setInterval> | undefined;
  try {
    let claim = await ports.lock.claim(listener, stopToken);
    if (!claim.ok && request.force) {
      ports.debug("listen.force", { pid: claim.holder.pid });
      await ports.lock.stopHolder(claim.holder, signal);
      claim = await ports.lock.claim(listener, stopToken);
    }
    if (!claim.ok) return { ok: false, failure: { type: "already_running", holder: claim.holder } };
    claimed = true;

    // Before the hook server: after a crash, old webhooks may still point here, and events arriving at once
    // would race the scan of tmp/.
    const finished = await ports.inbox.finishInterruptedWrites(signal);

    const eventSignal = new AbortController().signal; // events finish even while stopping
    const started = await request.servers.startHookServer(request.port, (event) => receiveEvent(ports, event, eventSignal));
    if (!started.ok) return { ok: false, failure: { type: "port_in_use", port: request.port } };
    hooks = started;
    ports.debug("listen.started", { port: request.port, finished_writes: finished });

    // Not the run's signal: a Ctrl-C meanwhile lets the calls finish, and every webhook turned on is then
    // turned off again below, never left pointing here.
    const atStart = await ports.inbox.loadAgents(signal);
    const startDeadline = AbortSignal.timeout(WEBHOOKS_TIMEOUT_MS);
    const webhooksOn: WebhookChange[] = [
      ...atStart.unreadable.map((unreadable) => ({
        unreadable,
        result: "failed" as const,
        // Setup needs the workspace, which is what the broken file lost, so the user gets it from the dashboard.
        // No restart: with a listener running, setup turns the webhook on and saves the secret itself.
        reason: `couldn't read ${unreadable.path} (${unreadable.reason}), so its webhook wasn't turned on; run inbots agent setup ${unreadable.id} --workspace <workspace id from the dashboard>`,
      })),
      ...(signal.aborted ? [] : await Promise.all(atStart.agents.map((agent) => turnOn(agent, startDeadline)))),
    ];
    await recordFailures(webhooksOn, "on");
    request.onStarted?.({ listener, webhooks: webhooksOn });

    await cleanUp();
    cleanUpTimer = setInterval(() => void cleanUp(), CLEAN_UP_EVERY_MS);

    const by = await Promise.race([
      stopRequest.then(() => "stop_request" as const),
      aborted(signal).then(() => "signal" as const),
    ]);
    ports.debug("listen.stopping", { by });
    clearInterval(cleanUpTimer);
    cleanUpTimer = undefined;

    const shutdown = AbortSignal.timeout(WEBHOOKS_TIMEOUT_MS);
    const toTurnOff = await agentsToTurnOff(atStart, shutdown);
    const webhooksOff: WebhookChange[] = [
      ...toTurnOff.unreadable.map((unreadable) => ({
        unreadable,
        result: "failed" as const,
        reason: `couldn't read ${unreadable.path} (${unreadable.reason}); its webhook may still point here, so run inbots agent setup ${unreadable.id} --workspace <workspace id from the dashboard>, then run listen again`,
      })),
      ...(await Promise.all(toTurnOff.agents.map((agent) => turnOff(agent, shutdown)))),
    ];
    await recordFailures(webhooksOff, "off");
    return { ok: true, status: "stopped", by, webhooks: webhooksOff };
  } finally {
    if (cleanUpTimer !== undefined) clearInterval(cleanUpTimer);
    await hooks?.close();
    await control.close();
    if (claimed) await ports.lock.release(listener);
  }

  // One agent's failure is recorded and the others go on; its events keep failing visibly on Inbots.
  async function turnOn(agent: Agent, callSignal: AbortSignal): Promise<WebhookChange> {
    try {
      const set = await ports.api.setWebhook(token, agent.workspace, agent.id, hookUrl(request.url, agent.id), callSignal);
      if (!set.ok) return { agent, result: "failed", reason: set.failure.reason };
      if (set.data.status === "not_found") return { agent, result: "failed", reason: "the agent is no longer on Inbots" };
      if (set.data.status === "refused") return { agent, result: "failed", reason: set.data.message };
      await ports.signingSecrets.write(signingSecretName(agent.id), set.data.secret, callSignal);
      return { agent, result: "on" };
    } catch (error) {
      return { agent, result: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  // The server clears only while the webhook still points here, so stopping one machine never cuts off
  // another that took the agent over.
  async function turnOff(agent: Agent, stopSignal: AbortSignal): Promise<WebhookChange> {
    try {
      const cleared = await ports.api.clearWebhook(token, agent.workspace, agent.id, hookUrl(request.url, agent.id), stopSignal);
      if (!cleared.ok) return { agent, result: "failed", reason: cleared.failure.reason };
      return { agent, result: cleared.data.status === "cleared" ? "off" : "skipped" };
    } catch (error) {
      return { agent, result: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  // Read again, so agents set up while listening are included: setup turned their webhook on itself. An
  // agent.json broken while running still has its copy from the start, which is enough to turn it off.
  async function agentsToTurnOff(atStart: LoadedAgents, stopSignal: AbortSignal): Promise<LoadedAgents> {
    let now: LoadedAgents;
    try {
      now = await ports.inbox.loadAgents(stopSignal);
    } catch (error) {
      ports.debug("listen.reload_failed", { reason: error instanceof Error ? error.message : String(error) });
      return atStart;
    }
    const fromStart = new Map(atStart.agents.map((agent) => [agent.id, agent]));
    return {
      agents: [...now.agents, ...now.unreadable.flatMap((broken) => fromStart.get(broken.id) ?? [])],
      unreadable: now.unreadable.filter((broken) => !fromStart.has(broken.id)),
    };
  }

  async function recordFailures(changes: WebhookChange[], turning: "on" | "off"): Promise<void> {
    const failed = changes.filter((change) => change.result === "failed");
    for (const change of changes) ports.debug(`listen.webhook_${turning}`, { agent_id: agentId(change), result: change.result });
    if (failed.length === 0) return;
    const names = failed.map((change) => `${"agent" in change ? change.agent.username : change.unreadable.id} (${change.reason})`).join(", ");
    await ports.lock.recordActivity({ lastError: { at: new Date().toISOString(), message: `Couldn't turn the webhook ${turning} for ${names}` } }).catch(() => undefined);
  }

  async function cleanUp(): Promise<void> {
    if (cleaning) return;
    cleaning = true;
    try {
      const now = new Date();
      const returned = await ports.inbox.returnStuckEvents(now, signal);
      const deleted = await ports.inbox.deleteOldSeen(now, signal);
      ports.debug("listen.clean_up", { returned, deleted });
    } catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof Error ? error.message : String(error);
      ports.debug("listen.clean_up_failed", { reason });
      await ports.lock.recordActivity({ lastError: { at: new Date().toISOString(), message: `Couldn't clean up the event queues: ${reason}` } }).catch(() => undefined);
    } finally {
      cleaning = false;
    }
  }
}

function agentId(change: WebhookChange): string {
  return "agent" in change ? change.agent.id : change.unreadable.id;
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}
