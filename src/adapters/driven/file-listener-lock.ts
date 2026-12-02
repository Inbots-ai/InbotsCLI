// ListenerLock on disk: ~/.inbots/listener.lock holds the running listener and its stop token (0600, created
// with O_EXCL so only one start can win), and ~/.inbots/listener.json holds what the listener last did.
// "Alive" needs two things, because a pid can be reused after a crash: the pid runs, and the control port
// written in the lock answers GET /listener with the lock's instanceId.
import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DebugLog } from "../../ports/debug-log.ts";
import type { ListenerActivity, ListenerInfo, ListenerLock } from "../../ports/listener-lock.ts";

const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;
const PROBE_TIMEOUT_MS = 1000;
const PROBE_ATTEMPTS = 2; // a busy event loop or a laptop waking can miss one probe
const STOP_WAIT_MS = 10_000;
const POLL_MS = 100;

type LockFile = { listener: ListenerInfo; stopToken: string };

export function createFileListenerLock(options: { dir: string; debug: DebugLog; stopWaitMs?: number }): ListenerLock {
  const { dir, debug } = options;
  const stopWaitMs = options.stopWaitMs ?? STOP_WAIT_MS;
  const lockPath = join(dir, "listener.lock");
  const activityPath = join(dir, "listener.json");

  async function readLock(): Promise<LockFile | "missing" | "unreadable"> {
    let text: string;
    try {
      text = await readFile(lockPath, "utf8");
    } catch (error) {
      if (isCode(error, "ENOENT")) return "missing";
      throw error;
    }
    try {
      const parsed = JSON.parse(text) as LockFile;
      return typeof parsed.listener?.instanceId === "string" && typeof parsed.stopToken === "string" ? parsed : "unreadable";
    } catch {
      return "unreadable"; // a crash mid-write; treated as stale
    }
  }

  // Written whole to a temp file, then linked into place: link fails if the lock exists, and the lock is
  // never seen half-written (an O_EXCL create is empty for a moment, and a second start would call that stale).
  async function create(file: LockFile): Promise<boolean> {
    const temporary = `${lockPath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, JSON.stringify(file), { mode: FILE_MODE });
    try {
      await link(temporary, lockPath);
      return true;
    } catch (error) {
      if (isCode(error, "EEXIST")) return false;
      throw error;
    } finally {
      await unlink(temporary).catch(ifMissing(undefined));
    }
  }

  async function heldBy(instanceId: string): Promise<boolean> {
    const lock = await readLock();
    return typeof lock === "object" && lock.listener.instanceId === instanceId;
  }

  return {
    async claim(listener, stopToken) {
      await mkdir(dir, { recursive: true, mode: FOLDER_MODE });
      const file = { listener, stopToken };
      if (await create(file)) return claimed();
      const existing = await readLock();
      if (typeof existing === "object" && (await isAlive(existing.listener))) return refused(existing.listener);
      // ponytail: two starts racing over the same stale lock can both delete it; the O_EXCL retry still lets
      // only one win, but the loser may delete the winner's fresh lock first. Needs two starts within
      // milliseconds of each other after a crash; a rename-and-check dance fixes it if it ever matters.
      await unlink(lockPath).catch(ifMissing(undefined));
      debug("lock.stale_removed", { pid: typeof existing === "object" ? existing.listener.pid : 0 });
      if (await create(file)) return claimed();
      const winner = await readLock();
      if (typeof winner === "object") return refused(winner.listener);
      throw new Error(`another listener is starting and ${lockPath} can't be read yet`);
    },

    async release(listener) {
      if (!(await heldBy(listener.instanceId))) return;
      await unlink(lockPath).catch(ifMissing(undefined));
      debug("lock.released", {});
    },

    async readState() {
      const [lock, activity] = await Promise.all([readLock(), readActivity()]);
      if (typeof lock === "object" && (await isAlive(lock.listener))) {
        return { status: "running", listener: lock.listener, activity };
      }
      return { status: "stopped", activity };
    },

    async recordActivity(update) {
      await mkdir(dir, { recursive: true, mode: FOLDER_MODE });
      const merged = { ...(await readActivity()), ...update };
      const temporary = `${activityPath}.${randomBytes(4).toString("hex")}.tmp`; // events arrive at once
      await writeFile(temporary, JSON.stringify(merged), { mode: FILE_MODE });
      await rename(temporary, activityPath);
    },

    async stopHolder(holder, signal) {
      const lock = await readLock();
      if (typeof lock !== "object" || lock.listener.instanceId !== holder.instanceId) return { status: "stopped" };
      // A clean stop turns the holder's webhooks off; a kill can't, so it's only the fallback.
      const asked = await fetch(`http://127.0.0.1:${holder.controlPort}/listener/stop`, {
        method: "POST",
        headers: { "inbots-stop-token": lock.stopToken },
        signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
      }).then(
        (response) => response.ok,
        () => false,
      );
      debug("lock.stop_asked", { pid: holder.pid, accepted: asked });
      if (await waitUntil(async () => !(await heldBy(holder.instanceId)), stopWaitMs, signal)) {
        return { status: "stopped" };
      }
      // The pid may have been reused since the wait began: kill only a process that still answers as this
      // listener. Anything else means the listener is gone, so its lock is stale.
      if (!(await isAlive(holder))) {
        if (await heldBy(holder.instanceId)) await unlink(lockPath).catch(ifMissing(undefined));
        debug("lock.stop_gone", { pid: holder.pid });
        return { status: "stopped" };
      }
      try {
        process.kill(holder.pid, "SIGKILL");
      } catch (error) {
        if (!isCode(error, "ESRCH")) throw error;
      }
      await waitUntil(async () => !isRunning(holder.pid), 2000, signal);
      if (await heldBy(holder.instanceId)) await unlink(lockPath).catch(ifMissing(undefined));
      debug("lock.killed", { pid: holder.pid });
      return { status: "killed" };
    },
  };

  async function readActivity(): Promise<ListenerActivity> {
    const text = await readFile(activityPath, "utf8").catch(ifMissing(undefined));
    if (text === undefined) return {};
    try {
      const { lastEventAt, lastError } = JSON.parse(text) as ListenerActivity;
      return {
        ...(typeof lastEventAt === "string" ? { lastEventAt } : {}),
        ...(typeof lastError === "string" ? { lastError } : {}),
      };
    } catch {
      return {};
    }
  }

  function claimed() {
    debug("lock.claim", { result: "claimed" });
    return { ok: true } as const;
  }

  function refused(holder: ListenerInfo) {
    debug("lock.claim", { result: "held", pid: holder.pid });
    return { ok: false, holder } as const;
  }
}

async function isAlive(listener: ListenerInfo): Promise<boolean> {
  if (!isRunning(listener.pid)) return false;
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${listener.controlPort}/listener`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      const body = (await response.json()) as { instanceId?: unknown };
      // A wrong id is a reused pid or port, which a retry can't change.
      return response.ok && body.instanceId === listener.instanceId;
    } catch {
      // no answer: try once more before calling it dead
    }
  }
  return false;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isCode(error, "EPERM"); // exists, but belongs to another user
  }
}

async function waitUntil(done: () => Promise<boolean> | boolean, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await sleep(POLL_MS, undefined, { signal });
  }
  return done();
}

function ifMissing<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (isCode(error, "ENOENT")) return fallback;
    throw error;
  };
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
