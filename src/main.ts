// The composition root: the command table, help text and dispatch. Later steps
// build the adapters here and add their commands to `commands`.
import pkg from "../package.json" with { type: "json" };

export type Io = { out(text: string): void; err(text: string): void };

export type Command = { summary: string; run(args: string[], io: Io): Promise<number> };

// One level of subcommands only: `inbots auth login`.
export type CommandGroup = { summary: string; subcommands: Record<string, Command> };

export const commands: Record<string, Command | CommandGroup> = {};

const HELP_WORDS = ["help", "--help", "-h"];

export async function main(
  argv: string[],
  io: Io,
  commandList: Record<string, Command | CommandGroup> = commands,
): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || HELP_WORDS.includes(name)) {
    io.out(helpText(commandList));
    return 0;
  }
  if (name === "--version") {
    io.out(`${pkg.version}\n`);
    return 0;
  }

  const entry = commandNamed(commandList, name);
  if (entry === undefined) {
    io.err(`Unknown command "${name}".\n\n${helpText(commandList)}`);
    return 2;
  }
  if (!("subcommands" in entry)) return runCaught(entry, rest, io);

  const [subName, ...subArgs] = rest;
  if (subName === undefined || HELP_WORDS.includes(subName)) {
    io.out(groupHelpText(name, entry));
    return 0;
  }
  const subcommand = commandNamed(entry.subcommands, subName);
  if (subcommand === undefined) {
    io.err(`Unknown command "${name} ${subName}".\n\n${groupHelpText(name, entry)}`);
    return 2;
  }
  return runCaught(subcommand, subArgs, io);
}

export function helpText(commandList: Record<string, Command | CommandGroup>): string {
  return (
    `Usage: inbots <command> [options]\n` +
    `\n` +
    `Commands:\n` +
    summaryLines(commandList) +
    `\n` +
    `Run inbots --version to print the version.\n`
  );
}

export function groupHelpText(name: string, group: CommandGroup): string {
  return `Usage: inbots ${name} <command> [options]\n\nCommands:\n${summaryLines(group.subcommands)}`;
}

// A plain `list[name]` also finds what every object inherits (`constructor`,
// `__proto__`), which would run as a command instead of being unknown.
function commandNamed<T>(list: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(list, name) ? list[name] : undefined;
}

async function runCaught(command: Command, args: string[], io: Io): Promise<number> {
  try {
    return await command.run(args, io);
  } catch (error) {
    io.err(`inbots: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function summaryLines(list: Record<string, { summary: string }>): string {
  const names = Object.keys(list).sort();
  if (names.length === 0) return "  (none yet)\n";
  const width = Math.max(...names.map((name) => name.length));
  return names.map((name) => `  ${name.padEnd(width)}   ${list[name]?.summary}\n`).join("");
}
