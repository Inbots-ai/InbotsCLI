// One listener per machine: the lock it holds while running, what it last did, and stopping another
// listener for --force. Process control, not storage, so a SQLite AgentInbox never touches it.
// A disk failure throws an Error whose message is the reason. Only stopHolder takes a signal: the other
// calls are quick local file I/O, like file-secret-store's.

export interface ListenerLock {
  // Refused while a live listener holds the lock. A stale lock (dead process, or a live pid whose control
  // port doesn't answer with the lock's instanceId) is taken over.
  // stopToken: 32 random bytes in hex, the only thing that lets a caller stop this listener over its control
  // port. The adapter keeps it in the 0600 lock file and never returns it, so no command can print it.
  claim(listener: ListenerInfo, stopToken: string): Promise<ClaimResult>;
  release(listener: ListenerInfo): Promise<void>; // only if the lock is still this listener's
  readState(): Promise<ListenerState>;
  recordActivity(activity: ListenerActivity): Promise<void>; // merges into what's recorded
  // Asks the holder to stop over its control port, using the token from the lock file; waits for the lock;
  // kills it after about 10 s.
  stopHolder(holder: ListenerInfo, signal: AbortSignal): Promise<StopResult>;
}

export type ListenerInfo = {
  instanceId: string;
  pid: number;
  port: number;
  controlPort: number;
  url: string;
  startedAt: string; // ISO 8601
};

export type ListenerActivity = { lastEventAt?: string; lastError?: string };

export type ClaimResult = { ok: true } | { ok: false; holder: ListenerInfo };

export type ListenerState =
  | { status: "running"; listener: ListenerInfo; activity: ListenerActivity }
  | { status: "stopped"; activity: ListenerActivity };

export type StopResult = { status: "stopped" } | { status: "killed" };
