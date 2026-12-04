// The fallback for machines with no keychain: ~/.inbots/credentials.json, a JSON
// map from name to secret, readable only by its user. It ignores the signal:
// file I/O here is quick and can't hang like a keychain prompt.
// It also always holds agents' signing secrets, so two inbots runs can write it at
// once (two agent setups, or setup beside auth login). Each change holds
// credentials.json.lock, so neither write is lost. Reads take no lock: the rename
// is atomic, so a reader sees the old file or the new one.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { DebugLog } from "../../../ports/debug-log.ts";
import type { SecretLocation, SecretStore } from "../../../ports/secret-store.ts";

const FILE_MODE = 0o600;
const FOLDER_MODE = 0o700;
const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 20;
// A change holds the lock for milliseconds, so a lock this old was left by a crashed run.
const STALE_LOCK_MS = 30_000;

export function createFileSecretStore(options: {
  path: string;
  platform: NodeJS.Platform;
  warn: (text: string) => void;
  debug: DebugLog;
  lockWaitMs?: number;
}): SecretStore {
  const { path, platform, warn, debug } = options;
  const lockPath = `${path}.lock`;
  const lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const location: SecretLocation = { type: "file", path };
  // Windows never reports 0600 and chmod can't set it; the user profile folder is
  // already private to the user.
  const checksMode = platform !== "win32";
  let warnedAboutMode = false;

  return {
    async read(name) {
      const secrets = await readSecrets();
      // hasOwn: a name like "constructor" must not find Object.prototype's.
      const secret = Object.hasOwn(secrets, name) ? secrets[name] : undefined;
      debug("file.read", { path, result: secret === undefined ? "none" : "ok" });
      return secret === undefined ? undefined : { secret, location };
    },
    async write(name, secret) {
      await whileLocked(async () => {
        const secrets = await readSecrets();
        secrets[name] = secret;
        await writeSecrets(secrets);
      });
      debug("file.write", { path, result: "ok" });
      return location;
    },
    async remove(name) {
      // Checked first without the lock, so logout on a machine with no file never creates ~/.inbots.
      const removed = Object.hasOwn(await readSecrets(), name) && (await whileLocked(async () => {
        const secrets = await readSecrets();
        if (!Object.hasOwn(secrets, name)) return false;
        delete secrets[name];
        await writeSecrets(secrets);
        return true;
      }));
      debug("file.remove", { path, result: removed ? "ok" : "none" });
    },
  };

  // The lock is a file only one process can create (O_EXCL). A run that finds it waits; one that
  // finds it older than STALE_LOCK_MS deletes it, since its holder died mid-change.
  async function whileLocked<T>(change: () => Promise<T>): Promise<T> {
    await mkdir(dirname(path), { recursive: true, mode: FOLDER_MODE });
    const giveUpAt = Date.now() + lockWaitMs;
    for (;;) {
      try {
        await (await open(lockPath, "wx", FILE_MODE)).close();
        break;
      } catch (error) {
        if (!isAlreadyExists(error)) throw new Error(`couldn't lock ${path} (${messageOf(error)})`, { cause: error });
      }
      if (await removedStaleLock()) continue;
      if (Date.now() >= giveUpAt) {
        throw new Error(`${path} is being changed by another inbots command; if none is running, delete ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    try {
      return await change();
    } finally {
      await rm(lockPath, { force: true });
    }
  }

  async function removedStaleLock(): Promise<boolean> {
    let modifiedAt: number;
    try {
      modifiedAt = (await stat(lockPath)).mtimeMs;
    } catch (error) {
      if (isMissingFile(error)) return true; // released between our create and stat: try again now
      throw error;
    }
    if (Date.now() - modifiedAt < STALE_LOCK_MS) return false;
    await rm(lockPath, { force: true });
    debug("file.lock", { path, stale_lock_removed: true });
    return true;
  }

  async function readSecrets(): Promise<Record<string, string>> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return {};
      throw new Error(`couldn't read ${path} (${messageOf(error)})`, { cause: error });
    }
    if (checksMode && !warnedAboutMode) {
      const mode = (await stat(path)).mode & 0o777;
      if ((mode & ~FILE_MODE) !== 0) {
        warnedAboutMode = true;
        debug("file.read", { path, mode_warning: true });
        warn(`${path} can be read by other users (mode ${mode.toString(8)}). Run: chmod 600 ${path}\n`);
      }
    }
    const secrets = parseSecrets(text);
    if (secrets === undefined) throw new Error(`${path} isn't valid JSON; delete it to sign in again`);
    return secrets;
  }

  // A temp file in the same folder, renamed over the old one, so a crash mid-write
  // never leaves half a file. The chmod runs every time, in case the file existed
  // with a wider mode.
  async function writeSecrets(secrets: Record<string, string>): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: FOLDER_MODE });
    const tempPath = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(secrets, null, 2)}\n`, { mode: FILE_MODE });
      await rename(tempPath, path);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw new Error(`couldn't write ${path} (${messageOf(error)})`, { cause: error });
    }
    if (checksMode) await chmod(path, FILE_MODE);
  }
}

function parseSecrets(text: string): Record<string, string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const entries = Object.entries(parsed);
  if (!entries.every(([, value]) => typeof value === "string")) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
