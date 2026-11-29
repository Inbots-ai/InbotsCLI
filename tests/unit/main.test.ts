import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "../../package.json" with { type: "json" };
import { groupHelpText, helpText, main } from "../../src/main.ts";
import type { Command, CommandGroup, Io } from "../../src/main.ts";

type Captured = Io & { stdout: string; stderr: string };

function captureIo(): Captured {
  const io: Captured = {
    stdout: "",
    stderr: "",
    out: (text) => void (io.stdout += text),
    err: (text) => void (io.stderr += text),
  };
  return io;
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

function fakeList(): {
  list: Record<string, Command | CommandGroup>;
  doctor: ReturnType<typeof recordingCommand>;
  login: ReturnType<typeof recordingCommand>;
} {
  const doctor = recordingCommand("Check this machine", 3);
  const login = recordingCommand("Sign in", 4);
  const auth: CommandGroup = {
    summary: "Sign in and out",
    subcommands: { logout: recordingCommand("Sign out", 0), login },
  };
  return { list: { doctor, auth }, doctor, login };
}

test("no arguments prints help to stdout and exits 0", async () => {
  const io = captureIo();
  assert.equal(await main([], io, {}), 0);
  assert.equal(io.stdout, helpText({}));
  assert.match(io.stdout, /^Usage: inbots <command> \[options\]/);
  assert.equal(io.stderr, "");
});

test("help, --help and -h each print help to stdout and exit 0", async () => {
  const { list } = fakeList();
  for (const word of ["help", "--help", "-h"]) {
    const io = captureIo();
    assert.equal(await main([word], io, list), 0, word);
    assert.equal(io.stdout, helpText(list), word);
    assert.equal(io.stderr, "", word);
  }
});

test("--version prints the package.json version and exits 0", async () => {
  const io = captureIo();
  assert.equal(await main(["--version"], io, {}), 0);
  assert.equal(io.stdout, `${pkg.version}\n`);
});

test("an unknown command prints the error and help to stderr and exits 2", async () => {
  const { list } = fakeList();
  const io = captureIo();
  assert.equal(await main(["nope"], io, list), 2);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /^Unknown command "nope"\.\n/);
  assert.ok(io.stderr.endsWith(helpText(list)));
});

test("a command without subcommands gets the arguments after its name and its exit code is returned", async () => {
  const { list, doctor } = fakeList();
  assert.equal(await main(["doctor", "--fix", "x"], captureIo(), list), 3);
  assert.deepEqual(doctor.calls, [["--fix", "x"]]);
});

test("a subcommand gets the arguments after it and its exit code is returned", async () => {
  const { list, login } = fakeList();
  assert.equal(await main(["auth", "login", "--workspace", "w"], captureIo(), list), 4);
  assert.deepEqual(login.calls, [["--workspace", "w"]]);
});

test("a group alone, or with help, --help or -h, prints the group's help to stdout and exits 0", async () => {
  const { list } = fakeList();
  const auth = list.auth as CommandGroup;
  for (const argv of [["auth"], ["auth", "help"], ["auth", "--help"], ["auth", "-h"]]) {
    const io = captureIo();
    assert.equal(await main(argv, io, list), 0, argv.join(" "));
    assert.equal(io.stdout, groupHelpText("auth", auth), argv.join(" "));
    assert.equal(io.stderr, "", argv.join(" "));
  }
});

test("an unknown subcommand prints the error and the group's help to stderr and exits 2", async () => {
  const { list } = fakeList();
  const io = captureIo();
  assert.equal(await main(["auth", "nope"], io, list), 2);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /^Unknown command "auth nope"\.\n/);
  assert.ok(io.stderr.endsWith(groupHelpText("auth", list.auth as CommandGroup)));
});

test("a name inherited from Object, such as constructor or __proto__, is an unknown command, at the top level and as a subcommand", async () => {
  const { list } = fakeList();
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const top = captureIo();
    assert.equal(await main([name], top, list), 2, name);
    assert.match(top.stderr, new RegExp(`^Unknown command "${name}"`), name);

    const sub = captureIo();
    assert.equal(await main(["auth", name], sub, list), 2, `auth ${name}`);
    assert.match(sub.stderr, new RegExp(`^Unknown command "auth ${name}"`), `auth ${name}`);
  }
});

test('a command that throws prints "inbots: message" to stderr and exits 1', async () => {
  const io = captureIo();
  const list = { doctor: throwingCommand(new Error("keychain locked")) };
  assert.equal(await main(["doctor"], io, list), 1);
  assert.equal(io.stderr, "inbots: keychain locked\n");
  assert.equal(io.stdout, "");
});

test('a subcommand that throws prints "inbots: message" to stderr and exits 1', async () => {
  const io = captureIo();
  const list = { auth: { summary: "a", subcommands: { login: throwingCommand(new Error("expired")) } } };
  assert.equal(await main(["auth", "login"], io, list), 1);
  assert.equal(io.stderr, "inbots: expired\n");
});

test('a command that throws a non-Error prints "inbots:" and the value, and exits 1', async () => {
  const io = captureIo();
  assert.equal(await main(["doctor"], io, { doctor: throwingCommand(42) }), 1);
  assert.equal(io.stderr, "inbots: 42\n");
});

test("top-level help lists every command and group with its summary, sorted by name, without subcommands", () => {
  const { list } = fakeList();
  assert.equal(
    helpText(list),
    "Usage: inbots <command> [options]\n" +
      "\n" +
      "Commands:\n" +
      "  auth     Sign in and out\n" +
      "  doctor   Check this machine\n" +
      "\n" +
      "Run inbots --version to print the version.\n",
  );
  assert.match(helpText({}), /Commands:\n {2}\(none yet\)\n/);
});

test("group help lists each subcommand with its summary, sorted by name", () => {
  const { list } = fakeList();
  assert.equal(
    groupHelpText("auth", list.auth as CommandGroup),
    "Usage: inbots auth <command> [options]\n" +
      "\n" +
      "Commands:\n" +
      "  login    Sign in\n" +
      "  logout   Sign out\n",
  );
});
