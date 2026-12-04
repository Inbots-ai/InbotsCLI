// AgentInbox on disk: ~/.inbots/agents/<id>/{agent.json, queue/, seen/, tmp/, taken/}, one file per event.
// Every step is a rename or a link, each atomic on one file system, so a crash at any point leaves an event
// either queued, claimed in tmp/ (finished at the next start), or not yet accepted (the server retries).
//   queueEvent:  write tmp/<id>.<key> → link it as seen/<key> (fails if the key is known) → rename to queue/
//   take:        rename queue/<name> → taken/<name>; a reader that loses the race gets ENOENT and moves on
import { randomBytes } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Agent } from "../../ports/agent.ts";
import type { AgentInbox, QueueEventResult, TakenEvent, UnreadableAgent } from "../../ports/agent-inbox.ts";
import type { DebugLog } from "../../ports/debug-log.ts";

const STUCK_AFTER_MS = 10 * 60 * 1000;
// A setup in another process may be writing its agent.json temp right now; one this old is a crash's.
const AGENT_TEMP_STALE_MS = 60 * 1000;
const AGENT_TEMP = /^agent\.json\.[0-9a-f]+\.tmp$/;
const SEEN_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;
// Ids come from a URL path and keys from core; anything else could climb out of the folder.
const SAFE_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const FOLDERS = ["queue", "seen", "tmp", "taken"] as const;

let sequence = 0;

export function createFolderAgentInbox(options: { root: string; debug: DebugLog }): AgentInbox {
  const { root, debug } = options;
  const folder = (agentId: string, sub?: (typeof FOLDERS)[number]) =>
    sub === undefined ? join(root, agentId) : join(root, agentId, sub);

  async function isSetUp(agentId: string): Promise<boolean> {
    return SAFE_NAME.test(agentId) && (await exists(join(folder(agentId), "agent.json")));
  }

  async function agentIds(): Promise<string[]> {
    const entries = await readdir(root, { withFileTypes: true }).catch(ifMissing([]));
    return entries.filter((entry) => entry.isDirectory() && SAFE_NAME.test(entry.name)).map((entry) => entry.name);
  }

  return {
    async readAgents(signal) {
      signal.throwIfAborted();
      const agents: Agent[] = [];
      const unreadable: UnreadableAgent[] = [];
      for (const id of await agentIds()) {
        signal.throwIfAborted();
        const path = join(folder(id), "agent.json");
        const read = await readAgent(path);
        if (read === undefined) continue;
        if (typeof read === "string") unreadable.push({ id, path, reason: read });
        else agents.push(read);
      }
      debug("inbox.read_agents", { agents: agents.length, unreadable: unreadable.length });
      return { agents, unreadable };
    },

    async readAgent(agentId, signal) {
      signal.throwIfAborted();
      if (!SAFE_NAME.test(agentId)) return undefined;
      const path = join(folder(agentId), "agent.json");
      const read = await readAgent(path);
      if (typeof read === "string") {
        // Plain words for the user; the path is for debugging.
        debug("inbox.read_agent_failed", { agent_id: agentId, path, reason: read });
        throw new Error(`this agent's settings on this machine are damaged (${read})`);
      }
      return read;
    },

    async saveAgent(agent, signal) {
      signal.throwIfAborted();
      if (!SAFE_NAME.test(agent.id)) throw new Error(`agent id "${agent.id}" can't be used as a folder name`);
      for (const sub of FOLDERS) await mkdir(folder(agent.id, sub), { recursive: true, mode: FOLDER_MODE });
      // Beside agent.json, not in tmp/: tmp/ is for events, and finishInterruptedWrites empties it.
      const temporary = join(folder(agent.id), `agent.json.${randomBytes(4).toString("hex")}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(agent, null, 2), { mode: FILE_MODE });
        await rename(temporary, join(folder(agent.id), "agent.json"));
      } catch (error) {
        await unlink(temporary).catch(() => undefined); // the write's own error is the one to report
        throw error;
      }
      debug("inbox.save_agent", { agent: agent.id });
    },

    async queueEvent(agentId, key, body, signal) {
      signal.throwIfAborted();
      if (!SAFE_NAME.test(key)) throw new Error("event key must be letters, digits, - or _");
      if (!(await isSetUp(agentId))) return logged({ status: "unknown_agent" }, agentId);
      const name = `${newEventId()}.${key}`;
      const temporary = join(folder(agentId, "tmp"), name);
      await writeFile(temporary, body, { mode: FILE_MODE });
      try {
        await link(temporary, join(folder(agentId, "seen"), key));
      } catch (error) {
        await unlink(temporary).catch(ifMissing(undefined));
        if (isCode(error, "EEXIST")) return logged({ status: "duplicate" }, agentId);
        throw error;
      }
      await rename(temporary, join(folder(agentId, "queue"), name));
      return logged({ status: "queued" }, agentId);
    },

    async finishInterruptedWrites(signal) {
      signal.throwIfAborted();
      let finished = 0;
      const staleAgentTemp = Date.now() - AGENT_TEMP_STALE_MS;
      for (const id of await agentIds()) {
        for (const name of await olderThan(folder(id), staleAgentTemp)) {
          if (AGENT_TEMP.test(name)) await unlink(join(folder(id), name)).catch(ifMissing(undefined));
        }
        for (const name of await names(folder(id, "tmp"))) {
          const key = name.slice(name.indexOf(".") + 1);
          const temporary = join(folder(id, "tmp"), name);
          if (!SAFE_NAME.test(key)) {
            await unlink(temporary).catch(ifMissing(undefined));
            continue;
          }
          // Ours only if seen/<key> is this very file: otherwise the key belongs to an earlier event, or the
          // claim never happened and the server, which got no OK, sends the event again.
          // bigint: NTFS file ids can exceed 2^53, where two numbers could compare equal.
          const [mine, claimed] = await Promise.all([
            stat(temporary, { bigint: true }).catch(ifMissing(undefined)),
            stat(join(folder(id, "seen"), key), { bigint: true }).catch(ifMissing(undefined)),
          ]);
          if (mine !== undefined && claimed !== undefined && mine.ino === claimed.ino) {
            await rename(temporary, join(folder(id, "queue"), name));
            finished++;
          } else {
            await unlink(temporary).catch(ifMissing(undefined));
          }
        }
      }
      debug("inbox.finish_interrupted", { finished });
      return finished;
    },

    async requeueStuckEvents(now, signal) {
      signal.throwIfAborted();
      let requeued = 0;
      for (const id of await agentIds()) {
        for (const name of await olderThan(folder(id, "taken"), now.getTime() - STUCK_AFTER_MS)) {
          await rename(join(folder(id, "taken"), name), join(folder(id, "queue"), name)).catch(ifMissing(undefined));
          requeued++;
        }
      }
      debug("inbox.requeue_stuck", { requeued });
      return requeued;
    },

    async deleteOldSeen(now, signal) {
      signal.throwIfAborted();
      let deleted = 0;
      for (const id of await agentIds()) {
        for (const name of await olderThan(folder(id, "seen"), now.getTime() - SEEN_KEPT_MS)) {
          await unlink(join(folder(id, "seen"), name)).catch(ifMissing(undefined));
          deleted++;
        }
      }
      debug("inbox.delete_old_seen", { deleted });
      return deleted;
    },

    async takeNextEvent(agentId, signal) {
      signal.throwIfAborted();
      if (!SAFE_NAME.test(agentId)) return undefined;
      for (const name of (await names(folder(agentId, "queue"))).sort()) {
        const taken = join(folder(agentId, "taken"), name);
        try {
          await rename(join(folder(agentId, "queue"), name), taken);
        } catch (error) {
          if (isCode(error, "ENOENT")) continue; // another reader took it first
          throw error;
        }
        // The clock for requeueStuckEvents starts now. ponytail: seen/<key> is the same file, so its
        // 7 days restart too; a key kept a little longer is harmless.
        const time = new Date();
        await utimes(taken, time, time);
        const event: TakenEvent = { agentId, id: name, body: await readFile(taken, "utf8") };
        debug("inbox.take", { agent: agentId, result: "taken" });
        return event;
      }
      return undefined;
    },

    async deleteEvent(event, signal) {
      signal.throwIfAborted();
      if (!SAFE_NAME.test(event.agentId) || event.id.includes("/") || event.id.includes("\\")) return;
      await unlink(join(folder(event.agentId, "taken"), event.id)).catch(ifMissing(undefined));
      debug("inbox.delete_event", { agent: event.agentId });
    },

    async countUnreadEvents(agentId, signal) {
      signal.throwIfAborted();
      if (!SAFE_NAME.test(agentId)) return 0;
      return (await names(folder(agentId, "queue"))).length;
    },
  };

  function logged(result: QueueEventResult, agentId: string): QueueEventResult {
    debug("inbox.queue", { agent: agentId, result: result.status });
    return result;
  }
}

// A hand-edited or cut-off agent.json must name its path, or the user can't tell which file to fix.
/** The agent; undefined when there's no agent.json; a string saying why it can't be read. */
async function readAgent(path: string): Promise<Agent | string | undefined> {
  let text: string | undefined;
  try {
    text = await readFile(path, "utf8").catch(ifMissing(undefined));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? (error as Error).message; // EACCES, EISDIR
  }
  return text === undefined ? undefined : parseAgent(text);
}

function parseAgent(text: string): Agent | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  const agent = value as Partial<Agent> | null;
  const isAgent =
    typeof agent?.id === "string" &&
    typeof agent.username === "string" &&
    (agent.description === null || typeof agent.description === "string") &&
    typeof agent.workspace?.id === "string" &&
    typeof agent.workspace.name === "string" &&
    (agent.webhookUrl === null || typeof agent.webhookUrl === "string");
  return isAgent ? (agent as Agent) : "not an agent";
}

// Sorts by time, then by order within this process, then randomly across processes.
function newEventId(): string {
  sequence = (sequence + 1) % 1_000_000;
  return `${String(Date.now()).padStart(15, "0")}-${String(sequence).padStart(6, "0")}-${randomBytes(4).toString("hex")}`;
}

async function names(path: string): Promise<string[]> {
  return readdir(path).catch(ifMissing([]));
}

async function olderThan(path: string, cutoffMs: number): Promise<string[]> {
  const old: string[] = [];
  for (const name of await names(path)) {
    const info = await stat(join(path, name)).catch(ifMissing(undefined));
    if (info !== undefined && info.mtimeMs < cutoffMs) old.push(name);
  }
  return old;
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(ifMissing(undefined))) !== undefined;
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
