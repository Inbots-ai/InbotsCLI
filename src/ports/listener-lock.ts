// One listener per machine: the lock it holds while running, what it last did, and stopping another
// listener for --force. Process control, not storage, so a SQLite AgentInbox never touches it.
// A disk failure throws an Error whose message is the reason.

export interface ListenerLock {
  // Refused while a live listener holds the lock. A stale lock (dead process, or a live pid whose control
  // port doesn't answer with the lock's instanceId) is taken over.
  claim(listener: ListenerInfo): Promise<ClaimResult>;
  release(listener: ListenerInfo): Promise<void>; // only if the lock is still this listener's
  readState(): Promise<ListenerState>;
  recordActivity(activity: ListenerActivity): Promise<void>; // merges into what's recorded
  // Asks the holder to stop over its control port, waits for the lock, kills it after about 10 s.
  stopHolder(holder: ListenerInfo, signal: AbortSignal): Promise<StopResult>;
}

// stopToken: 32 random bytes in hex, the only thing that lets a caller stop the listener over its control
// port. Kept in the 0600 lock file; never printed.
export type ListenerInfo = {
  instanceId: string;
  pid: number;
  port: number;
  controlPort: number;
  url: string;
  startedAt: string; // ISO 8601
  stopToken: string;
};

export type ListenerActivity = { lastEventAt?: string; lastError?: string };

export type ClaimResult = { ok: true } | { ok: false; holder: ListenerInfo };

export type ListenerState =
  | { status: "running"; listener: ListenerInfo; activity: ListenerActivity }
  | { status: "stopped"; activity: ListenerActivity };

export type StopResult = { status: "stopped" } | { status: "killed" };
