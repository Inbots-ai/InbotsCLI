// argv to a command, help text, and how a command's end becomes an exit code.
// Shared by every command; main.ts only builds the table and calls dispatch.
import pkg from "../../../../package.json" with { type: "json" };
import type { DebugLog } from "../../../ports/debug-log.ts";

export type Io = { writeOut(text: string): void; writeErr(text: string): void };

export type Command = {
  summary: string;
  usage?: string; // in --help, and after a bad argument, e.g. "Usage: inbots auth login [options]"
  options?: { flags: string; description: string }[]; // --help adds "-h, --help" itself
  example?: string;
  run(args: string[], io: Io, signal: AbortSignal): Promise<number>;
};

// One level of subcommands only: `inbots auth login`. defaultCommand runs when the group is given no
// subcommand or only flags, so `inbots listen --url x` and `inbots listen status` both work.
export type CommandGroup = { summary: string; subcommands: Record<string, Command>; defaultCommand?: Command };

const HELP_ARGS = ["help", "--help", "-h"];
// On a command only the flags ask for help: a positional "help" is an argument.
const COMMAND_HELP_FLAGS = ["--help", "-h"];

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
  const { defaultCommand } = commandOrGroup;
  if (subName !== undefined && HELP_ARGS.includes(subName)) {
    io.writeOut(groupHelpText(name, commandOrGroup));
    return 0;
  }
  // A flag can't name a subcommand, so it belongs to the default.
  if (defaultCommand !== undefined && (subName === undefined || subName.startsWith("-"))) return runLogged(name, defaultCommand, rest);
  if (subName === undefined) {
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
    // Checked here, before the command runs, so help never builds its ports or
    // touches the keychain, and no command has to know about --help.
    if (asksForHelp(args)) {
      io.writeOut(commandHelpText(command));
      return 0;
    }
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
    `Run 'inbots --version' to print the version.\n` +
    `Run 'inbots <command> --help' for more.\n`
  );
}

// With a default, its own help comes first, since `inbots <group> --help` is what a user types to learn it.
export function groupHelpText(name: string, group: CommandGroup): string {
  const head = group.defaultCommand === undefined ? `Usage: inbots ${name} <command> [options]\n` : commandHelpText(group.defaultCommand);
  return `${head}\nCommands:\n${summaryLines(group.subcommands)}\nRun 'inbots ${name} <command> --help' for more.\n`;
}

// The gh/npm/clig.dev layout: summary, Usage, Options, Example.
export function commandHelpText(command: Command): string {
  const options = [...(command.options ?? []), { flags: "-h, --help", description: "Show this help" }];
  const width = Math.max(...options.map(({ flags }) => flags.length));
  return [
    `${command.summary}\n`,
    ...(command.usage === undefined ? [] : [`\n${command.usage}\n`]),
    `\nOptions:\n`,
    ...options.map(({ flags, description }) => `  ${flags.padEnd(width)}   ${description}\n`),
    ...(command.example === undefined ? [] : [`\nExample:\n  ${command.example}\n`]),
  ].join("");
}

// Anything after "--" is an operand, so `inbots x -- --help` still runs x.
function asksForHelp(args: string[]): boolean {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some((arg) => COMMAND_HELP_FLAGS.includes(arg));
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
