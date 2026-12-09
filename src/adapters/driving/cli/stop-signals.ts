// How a run is stopped from outside. The first SIGINT, SIGTERM or SIGHUP aborts the run, so a listener turns
// its webhooks off before exiting. A second Ctrl-C quits at once (exit 130), after the warning the command
// set; a second SIGTERM or SIGHUP is ignored, so a supervisor's retry doesn't cut that clean-up short.
// "Second" counts every signal: a Ctrl-C after a supervisor's SIGTERM quits at once, because a person at the
// keyboard who presses it during the clean-up wants out.
// A SIGINT less than 500 ms after the first signal is not a second Ctrl-C: under `npx`, npm forwards the terminal's
// SIGINT to the CLI, so one Ctrl-C arrives twice a few ms apart. It's ignored, so the listener still cleans up.
// This covers every command, not only listen (settled, task 3b): each one honours the abort, so a supervisor's
// SIGTERM ends it cleanly. One that hangs anyway needs SIGKILL, since a second SIGTERM is ignored.
import type { DebugLog } from "../../../ports/debug-log.ts";

type StreamWithErrors = { on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown };

export type SignalProcess = {
  on(event: "SIGINT" | "SIGTERM" | "SIGHUP", listener: () => void): unknown;
  exit(code: number): never;
  stdout: StreamWithErrors;
  stderr: StreamWithErrors;
};

export type StopSignals = {
  warnOnQuit(text: string): void; // what a second Ctrl-C prints before exit 130
  // After a hangup the terminal is gone, so a write fails with EPIPE or EIO; the listener keeps stopping
  // cleanly instead of crashing. Only listen calls this: agent events must still fail on EPIPE.
  ignoreBrokenPipeAfterHangup(): void;
};

// How long after the first stop signal a SIGINT is taken as the same Ctrl-C forwarded again, not a second one.
const REPEAT_WINDOW_MS = 500;

export function stopOnSignals(
  proc: SignalProcess,
  controller: AbortController,
  writeErr: (text: string) => void,
  debug: DebugLog,
  now: () => number = Date.now,
): StopSignals {
  let received = 0;
  let firstAt = 0;
  let hungUp = false;
  let quitWarning: string | undefined;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    proc.on(signal, () => {
      if (received > 0 && signal === "SIGINT" && now() - firstAt < REPEAT_WINDOW_MS) {
        debug("signals.repeat_ignored", { signal });
        return;
      }
      received++;
      if (received === 1) firstAt = now();
      debug("signals.received", { signal, count: received });
      if (signal === "SIGHUP") hungUp = true;
      if (received === 1) return controller.abort();
      if (signal !== "SIGINT") return;
      if (quitWarning !== undefined) writeErr(quitWarning);
      proc.exit(130);
    });
  }
  return {
    warnOnQuit(text) {
      quitWarning = text;
    },
    ignoreBrokenPipeAfterHangup() {
      for (const stream of [proc.stdout, proc.stderr]) {
        stream.on("error", (error) => {
          if (hungUp && (error.code === "EPIPE" || error.code === "EIO")) return;
          throw error;
        });
      }
    },
  };
}
