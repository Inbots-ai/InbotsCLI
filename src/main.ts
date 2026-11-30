// The one place that knows every part: it builds the adapters, fills the command
// table and hands both to dispatch. Later steps add their commands here.
import { createStderrDebugLog, NO_DEBUG } from "./adapters/driven/stderr-debug-log.ts";
import { dispatch } from "./adapters/driving/cli/command-dispatch.ts";
import type { Command, CommandGroup, Io } from "./adapters/driving/cli/command-dispatch.ts";

export const commands: Record<string, Command | CommandGroup> = {};

export async function main(argv: string[], io: Io): Promise<number> {
  // One controller for the whole run. After the first Ctrl-C the listener is gone,
  // so a second Ctrl-C gets Node's default and ends the process at once.
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());

  const debug = process.env.INBOTS_DEBUG === "1" ? createStderrDebugLog(io.writeErr, () => new Date()) : NO_DEBUG;
  return dispatch(commands, argv, io, controller.signal, debug);
}
