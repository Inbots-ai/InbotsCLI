import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import pkg from "../../package.json" with { type: "json" };
import { NO_DEBUG } from "../../src/adapters/driven/stderr-debug-log.ts";
import { commandHelpText, dispatch, groupHelpText, helpText } from "../../src/adapters/driving/cli/command-dispatch.ts";
import type { Command, CommandGroup, Io } from "../../src/adapters/driving/cli/command-dispatch.ts";
import { fakeDebugLog } from "../support/fake-debug-log.ts";

type CapturedIo = Io & { stdout: string; stderr: string };

function captureIo(): CapturedIo {
  const io: CapturedIo = {
    stdout: "",
    stderr: "",
    writeOut: (text) => void (io.stdout += text),
    writeErr: (text) => void (io.stderr += text),
  };
  return io;
}

// Every test that doesn't care about Ctrl-C or debug output runs through this.
function run(table: Record<string, Command | CommandGroup>, argv: string[], io: Io = captureIo()): Promise<number> {
  return dispatch(table, argv, io, new AbortController().signal, NO_DEBUG);
}

function recordingCommand(summary: string, exitCode: number): Command & { calls: string[][] } {
  const command = {
    summary,
    calls: [] as string[][],
    run: async (args: string[]) => {
      command.calls.push(args);
      return exitCode;
    },
  };
  return command;
}

function throwingCommand(thrown: unknown): Command {
  return {
    summary: "throws",
    run: async () => {
      throw thrown;
    },
  };
}

function fakeCommandTable(): {
  table: Record<string, Command | CommandGroup>;
  doctor: ReturnType<typeof recordingCommand>;
  login: ReturnType<typeof recordingCommand>;
} {
  const doctor = recordingCommand("Check this machine", 3);
  const login = recordingCommand("Sign in", 4);
  const auth: CommandGroup = {
    summary: "Sign in and out",
    subcommands: { logout: recordingCommand("Sign out", 0), login },
  };
  return { table: { doctor, auth }, doctor, login };
}

test("no arguments prints help to stdout and exits 0", async () => {
  const io = captureIo();
  assert.equal(await run({}, [], io), 0);
  assert.equal(io.stdout, helpText({}));
  assert.match(io.stdout, /^Usage: inbots <command> \[options\]/);
  assert.equal(io.stderr, "");
});

test("help, --help and -h each print help to stdout and exit 0", async () => {
  const { table } = fakeCommandTable();
  for (const word of ["help", "--help", "-h"]) {
    const io = captureIo();
    assert.equal(await run(table, [word], io), 0, word);
    assert.equal(io.stdout, helpText(table), word);
    assert.equal(io.stderr, "", word);
  }
});

test("--version prints the package.json version and exits 0", async () => {
  const io = captureIo();
  assert.equal(await run({}, ["--version"], io), 0);
  assert.equal(io.stdout, `${pkg.version}\n`);
});

test("an unknown command prints the error and help to stderr and exits 2", async () => {
  const { table } = fakeCommandTable();
  const io = captureIo();
  assert.equal(await run(table, ["nope"], io), 2);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /^Unknown command "nope"\.\n/);
  assert.ok(io.stderr.endsWith(helpText(table)));
});

test("a command without subcommands gets the arguments after its name and its exit code is returned", async () => {
  const { table, doctor } = fakeCommandTable();
  assert.equal(await run(table, ["doctor", "--fix", "x"]), 3);
  assert.deepEqual(doctor.calls, [["--fix", "x"]]);
});

test("a subcommand gets the arguments after it and its exit code is returned", async () => {
  const { table, login } = fakeCommandTable();
  assert.equal(await run(table, ["auth", "login", "--workspace", "w"]), 4);
  assert.deepEqual(login.calls, [["--workspace", "w"]]);
});

test("a group alone, or with help, --help or -h, prints the group's help to stdout and exits 0", async () => {
  const { table } = fakeCommandTable();
  const auth = table.auth as CommandGroup;
  for (const argv of [["auth"], ["auth", "help"], ["auth", "--help"], ["auth", "-h"]]) {
    const io = captureIo();
    assert.equal(await run(table, argv, io), 0, argv.join(" "));
    assert.equal(io.stdout, groupHelpText("auth", auth), argv.join(" "));
    assert.equal(io.stderr, "", argv.join(" "));
  }
});

test("an unknown subcommand prints the error and the group's help to stderr and exits 2", async () => {
  const { table } = fakeCommandTable();
  const io = captureIo();
  assert.equal(await run(table, ["auth", "nope"], io), 2);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /^Unknown command "auth nope"\.\n/);
  assert.ok(io.stderr.endsWith(groupHelpText("auth", table.auth as CommandGroup)));
});

test("a name inherited from Object, such as constructor or __proto__, is an unknown command, at the top level and as a subcommand", async () => {
  const { table } = fakeCommandTable();
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const top = captureIo();
    assert.equal(await run(table, [name], top), 2, name);
    assert.match(top.stderr, new RegExp(`^Unknown command "${name}"`), name);

    const sub = captureIo();
    assert.equal(await run(table, ["auth", name], sub), 2, `auth ${name}`);
    assert.match(sub.stderr, new RegExp(`^Unknown command "auth ${name}"`), `auth ${name}`);
  }
});

test('a command that throws prints "inbots: message" to stderr and exits 1', async () => {
  const io = captureIo();
  assert.equal(await run({ doctor: throwingCommand(new Error("keychain locked")) }, ["doctor"], io), 1);
  assert.equal(io.stderr, "inbots: keychain locked\n");
  assert.equal(io.stdout, "");
});

test('a subcommand that throws prints "inbots: message" to stderr and exits 1', async () => {
  const io = captureIo();
  const table = { auth: { summary: "a", subcommands: { login: throwingCommand(new Error("expired")) } } };
  assert.equal(await run(table, ["auth", "login"], io), 1);
  assert.equal(io.stderr, "inbots: expired\n");
});

test('a command that throws a non-Error prints "inbots:" and the value, and exits 1', async () => {
  const io = captureIo();
  assert.equal(await run({ doctor: throwingCommand(42) }, ["doctor"], io), 1);
  assert.equal(io.stderr, "inbots: 42\n");
});

test("top-level help lists every command and group with its summary, sorted by name, without subcommands", () => {
  const { table } = fakeCommandTable();
  assert.equal(
    helpText(table),
    "Usage: inbots <command> [options]\n" +
      "\n" +
      "Commands:\n" +
      "  auth     Sign in and out\n" +
      "  doctor   Check this machine\n" +
      "\n" +
      "Run 'inbots --version' to print the version.\n" +
      "Run 'inbots <command> --help' for more.\n",
  );
  assert.match(helpText({}), /Commands:\n {2}\(none yet\)\n/);
});

test("group help lists each subcommand with its summary, sorted by name", () => {
  const { table } = fakeCommandTable();
  assert.equal(
    groupHelpText("auth", table.auth as CommandGroup),
    "Usage: inbots auth <command> [options]\n" +
      "\n" +
      "Commands:\n" +
      "  login    Sign in\n" +
      "  logout   Sign out\n" +
      "\n" +
      "Run 'inbots auth <command> --help' for more.\n",
  );
});

test("the signal reaches the command", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const command: Command = { summary: "s", run: async (_args, _io, signal) => ((received = signal), 0) };
  await dispatch({ auth: { summary: "a", subcommands: { login: command } } }, ["auth", "login"], captureIo(), controller.signal, NO_DEBUG);
  assert.equal(received, controller.signal);
});

test("an aborted command prints Cancelled. and exits 130", async () => {
  const controller = new AbortController();
  const command: Command = {
    summary: "s",
    run: async (_args, _io, signal) => {
      controller.abort();
      signal.throwIfAborted();
      return 0;
    },
  };
  const io = captureIo();
  assert.equal(await dispatch({ doctor: command }, ["doctor"], io, controller.signal, NO_DEBUG), 130);
  assert.equal(io.stderr, "Cancelled.\n");
  assert.equal(io.stdout, "");
});

test("a parseArgs error exits 2 with the message and the usage line", async () => {
  const command: Command = {
    summary: "Sign in",
    usage: "Usage: inbots auth login [options]",
    run: async (args) => {
      parseArgs({ args, options: { browser: { type: "boolean" } }, allowNegative: true, strict: true });
      return 0;
    },
  };
  const io = captureIo();
  assert.equal(await run({ auth: { summary: "a", subcommands: { login: command } } }, ["auth", "login", "--nope"], io), 2);
  assert.match(io.stderr, /^Unknown option '--nope'/);
  assert.ok(io.stderr.endsWith("\n\nUsage: inbots auth login [options]\n"));
});

test("with NO_DEBUG no debug line is written; with a debug log, command.start and command.end carry the command and exit code", async () => {
  const { table } = fakeCommandTable();
  const quiet = captureIo();
  await run(table, ["auth", "login"], quiet);
  assert.equal(quiet.stderr, "");

  const recorded = fakeDebugLog();
  await dispatch(table, ["auth", "login", "--workspace", "w"], captureIo(), new AbortController().signal, recorded.log);
  assert.deepEqual(
    recorded.events.map(({ event, fields }) => [event, fields.command, fields.exit_code]),
    [
      ["command.start", "auth login", undefined],
      ["command.end", "auth login", 4],
    ],
  );
  assert.equal(typeof recorded.events[1]?.fields.ms, "number");
  recorded.assertNoSecrets(["--workspace"]);
});

test("--help or -h after a command prints its summary and usage to stdout, exits 0, and never runs it", async () => {
  const login = Object.assign(recordingCommand("Sign in", 4), {
    usage: "Usage: inbots auth login [options]",
    options: [{ flags: "--no-browser", description: "Don't open a browser" }],
    example: "inbots auth login",
  });
  const logout = Object.assign(recordingCommand("Sign out", 0), { usage: "Usage: inbots auth logout" });
  const table = { auth: { summary: "Sign in and out", subcommands: { login, logout } }, doctor: recordingCommand("Check this machine", 3) };
  for (const argv of [["auth", "login", "--help"], ["auth", "login", "-h"], ["auth", "login", "--no-browser", "--help"]]) {
    const io = captureIo();
    assert.equal(await run(table, argv, io), 0, argv.join(" "));
    assert.equal(
      io.stdout,
      "Sign in\n\nUsage: inbots auth login [options]\n\nOptions:\n  --no-browser   Don't open a browser\n  -h, --help     Show this help\n\nExample:\n  inbots auth login\n",
    );
    assert.equal(io.stderr, "");
  }
  const io = captureIo();
  assert.equal(await run(table, ["auth", "logout", "-h"], io), 0);
  assert.equal(io.stdout, "Sign out\n\nUsage: inbots auth logout\n\nOptions:\n  -h, --help   Show this help\n");
  assert.equal(await run(table, ["doctor", "--help"]), 0);
  assert.deepEqual([login.calls, logout.calls, table.doctor.calls], [[], [], []]);
});

test("a positional help, or --help after --, is passed to the command as an argument", async () => {
  const { table, login } = fakeCommandTable();
  assert.equal(await run(table, ["auth", "login", "help"]), 4);
  assert.equal(await run(table, ["auth", "login", "--", "--help"]), 4);
  assert.deepEqual(login.calls, [["help"], ["--", "--help"]]);
});

test("command help with no usage, options or example is the summary and -h, --help", () => {
  assert.equal(commandHelpText(recordingCommand("Check this machine", 0)), "Check this machine\n\nOptions:\n  -h, --help   Show this help\n");
});

// A group with a default, like listen: `listen --url x` runs the default, `listen status` the subcommand.
function groupWithDefault() {
  const listen = { ...recordingCommand("Receive your agents' messages", 5), usage: "Usage: inbots listen --url <url>" };
  const status = recordingCommand("Show the listener", 6);
  const group: CommandGroup = { summary: "Run the listener", subcommands: { status }, defaultCommand: listen };
  return { table: { listen: group }, group, listen, status };
}

test("a group with a default runs the default when given only flags, with every argument", async () => {
  const { table, listen, status } = groupWithDefault();
  assert.equal(await run(table, ["listen", "--url", "x"]), 5);
  assert.deepEqual(listen.calls, [["--url", "x"]]);
  assert.deepEqual(status.calls, []);
});

test("a group with a default runs the default when given nothing, so its own usage error can answer", async () => {
  const { table, listen } = groupWithDefault();
  assert.equal(await run(table, ["listen"]), 5);
  assert.deepEqual(listen.calls, [[]]);
});

test("a group with a default still runs a named subcommand", async () => {
  const { table, listen, status } = groupWithDefault();
  assert.equal(await run(table, ["listen", "status", "--json"]), 6);
  assert.deepEqual(status.calls, [["--json"]]);
  assert.deepEqual(listen.calls, []);
});

test("a group with a default: an unknown word is an unknown command, exit 2, never the default", async () => {
  const { table, group, listen } = groupWithDefault();
  const io = captureIo();
  assert.equal(await run(table, ["listen", "stauts"], io), 2);
  assert.match(io.stderr, /^Unknown command "listen stauts"\.\n/);
  assert.ok(io.stderr.endsWith(groupHelpText("listen", group)));
  assert.deepEqual(listen.calls, []);
});

test("a group with a default: help, --help and -h print the default's help, then the subcommands, and run nothing", async () => {
  const { table, group, listen } = groupWithDefault();
  for (const argv of [["listen", "help"], ["listen", "--help"], ["listen", "-h"]]) {
    const io = captureIo();
    assert.equal(await run(table, argv, io), 0, argv.join(" "));
    assert.equal(io.stdout, groupHelpText("listen", group), argv.join(" "));
  }
  assert.ok(groupHelpText("listen", group).startsWith(commandHelpText(listen)));
  assert.match(groupHelpText("listen", group), /\nCommands:\n {2}status +Show the listener\n/);
  assert.deepEqual(listen.calls, []);
});

test("a group with a default is listed once in top-level help, and its debug line names the group", async () => {
  const { table } = groupWithDefault();
  assert.equal(helpText(table).match(/^ {2}listen /gm)?.length, 1);
  const recorded = fakeDebugLog();
  await dispatch(table, ["listen", "--url", "x"], captureIo(), new AbortController().signal, recorded.log);
  assert.deepEqual(recorded.events.map(({ event, fields }) => [event, fields.command]), [["command.start", "listen"], ["command.end", "listen"]]);
  recorded.assertNoSecrets([]);
});
