import { test } from "node:test";
import assert from "node:assert/strict";
import { createStderrDebugLog, NO_DEBUG } from "../../src/adapters/driven/stderr-debug-log.ts";

const AT = new Date("2026-11-30T00:06:01.123Z");

function capturedDebugLog() {
  const lines: string[] = [];
  return { lines, debug: createStderrDebugLog((text) => void lines.push(text), () => AT) };
}

test("a line is the prefix, the ISO time, the event, then key=value pairs in the order given", () => {
  const { lines, debug } = capturedDebugLog();
  debug("http.response", { method: "POST", path: "/api/cli/device/token", status: 200, ms: 184, ok: true });
  debug("command.start");
  assert.deepEqual(lines, [
    "inbots debug 2026-11-30T00:06:01.123Z http.response method=POST path=/api/cli/device/token status=200 ms=184 ok=true\n",
    "inbots debug 2026-11-30T00:06:01.123Z command.start\n",
  ]);
});

test("a value with a space, quote or newline is JSON-quoted, so one event is always one line", () => {
  const { lines, debug } = capturedDebugLog();
  debug("login.poll", {
    reason: "connection refused",
    quoted: 'say "hi"',
    forged: "x\ninbots debug 2026-01-01T00:00:00.000Z fake.event",
    empty: "",
  });
  assert.equal(lines.length, 1);
  const line = lines[0] ?? "";
  assert.equal(line.indexOf("\n"), line.length - 1, "only the final newline");
  assert.ok(line.includes(' reason="connection refused"'));
  assert.ok(line.includes(' quoted="say \\"hi\\""'));
  assert.ok(line.includes(' forged="x\\ninbots debug'));
  assert.ok(line.includes(' empty=""'));
});

test("a control character, `=` or backslash is JSON-quoted, so a line can't carry a terminal escape or read as two pairs", () => {
  const { lines, debug } = capturedDebugLog();
  debug("keychain.call", { escape: "a\u001b[2Jb", pair: "a=b", backslash: "a\\b" });
  const line = lines[0] ?? "";
  assert.ok(!line.includes("\u001b"), "no raw ESC");
  assert.ok(line.includes(' escape="a\\u001b[2Jb"'));
  assert.ok(line.includes(' pair="a=b"'));
  assert.ok(line.includes(' backslash="a\\\\b"'));
});

test("NO_DEBUG writes nothing", () => {
  const original = process.stderr.write;
  let written = "";
  process.stderr.write = ((chunk: string) => ((written += chunk), true)) as typeof process.stderr.write;
  try {
    NO_DEBUG("command.start", { command: "auth login" });
  } finally {
    process.stderr.write = original;
  }
  assert.equal(written, "");
});
