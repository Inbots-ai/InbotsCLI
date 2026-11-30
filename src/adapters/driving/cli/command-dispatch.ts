// argv to a command, help text, and how a command's end becomes an exit code.
// Shared by every command; main.ts only builds the table and calls dispatch.
import pkg from "../../../../package.json" with { type: "json" };
import type { DebugLog } from "../../../ports/debug-log.ts";

export type Io = { writeOut(text: string): void; writeErr(text: string): void };

export type Command = {
  summary: string;
  usage?: string; // printed after a bad argument, e.g. "Usage: inbots auth login [--no-browser]"
  run(args: string[], io: Io, signal: AbortSignal): Promise<number>;
};

// One level of subcommands only: `inbots auth login`.
export type CommandGroup = { summary: string; subcommands: Record<string, Command> };

const HELP_ARGS = ["help", "--help", "-h"];

export async function dispatch(
  commandTable: Record<string, Command | CommandGroup>,
  argv: string[],
  io: Io,
  signal: AbortSignal,
  debug: DebugLog,
): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || HELP_ARGS.includes(name)) {
    io.writeOut(helpText(commandTable));
    return 0;
  }
  if (name === "--version") {
    io.writeOut(`${pkg.version}\n`);
    return 0;
  }

  const commandOrGroup = findCommand(commandTable, name);
  if (commandOrGroup === undefined) {
    io.writeErr(`Unknown command "${name}".\n\n${helpText(commandTable)}`);
    return 2;
  }
  if (!("subcommands" in commandOrGroup)) return runLogged(name, commandOrGroup, rest);

  const [subName, ...subArgs] = rest;
  if (subName === undefined || HELP_ARGS.includes(subName)) {
    io.writeOut(groupHelpText(name, commandOrGroup));
    return 0;
  }
  const subcommand = findCommand(commandOrGroup.subcommands, subName);
  if (subcommand === undefined) {
    io.writeErr(`Unknown command "${name} ${subName}".\n\n${groupHelpText(name, commandOrGroup)}`);
    return 2;
  }
  return runLogged(`${name} ${subName}`, subcommand, subArgs);

  async function runLogged(commandName: string, command: Command, args: string[]): Promise<number> {
    debug("command.start", { command: commandName });
    const startedAt = performance.now();
    const exitCode = await runCommand(command, args, io, signal);
    debug("command.end", { command: commandName, exit_code: exitCode, ms: Math.round(performance.now() - startedAt) });
    return exitCode;
  }
}

export function helpText(commandTable: Record<string, Command | CommandGroup>): string {
  return (
    `Usage: inbots <command> [options]\n` +
    `\n` +
    `Commands:\n` +
    summaryLines(commandTable) +
    `\n` +
    `Run inbots --version to print the version.\n`
  );
}

export function groupHelpText(name: string, group: CommandGroup): string {
  return `Usage: inbots ${name} <command> [options]\n\nCommands:\n${summaryLines(group.subcommands)}`;
}

// A plain `table[name]` also finds what every object inherits (`constructor`,
// `__proto__`), which would run as a command instead of being unknown.
export function findCommand<T>(table: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

// Turns a thrown error into an exit code, so no command prints its own crash.
// A command that returns normally keeps its own code, even after Ctrl-C.
export async function runCommand(command: Command, args: string[], io: Io, signal: AbortSignal): Promise<number> {
  try {
    return await command.run(args, io, signal);
  } catch (error) {
    if (signal.aborted) {
      io.writeErr("Cancelled.\n");
      return 130;
    }
    if (isParseArgsError(error)) {
      io.writeErr(`${error.message}\n${command.usage === undefined ? "" : `\n${command.usage}\n`}`);
      return 2;
    }
    io.writeErr(`inbots: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function isParseArgsError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_");
}

function summaryLines(list: Record<string, { summary: string }>): string {
  const names = Object.keys(list).sort();
  if (names.length === 0) return "  (none yet)\n";
  const width = Math.max(...names.map((name) => name.length));
  return names.map((name) => `  ${name.padEnd(width)}   ${list[name]?.summary}\n`).join("");
}
