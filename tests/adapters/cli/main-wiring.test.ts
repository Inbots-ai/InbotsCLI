import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

// Runs the real entry in a child with HOME in a temp folder, so the wiring is checked without touching
// this machine's ~/.inbots or adding signal handlers to the test process.
const BIN = new URL("../../../src/bin.ts", import.meta.url).pathname;

async function inbots(args: string[]) {
  const home = await mkdtemp(join(tmpdir(), "inbots-main-"));
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [BIN, ...args], { env: { ...process.env, HOME: home, INBOTS_DEBUG: "" } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("inbots listen --help shows listen's own help and lists status", async () => {
  const { code, stdout } = await inbots(["listen", "--help"]);
  assert.equal(code, 0);
  assert.ok(stdout.includes("Usage: inbots listen --url <public url>"), stdout);
  assert.ok(/\n {2}status +Show whether the listener runs/.test(stdout), stdout);
});

test("inbots listen status on a fresh machine says Not running. and exits 1", async () => {
  const { code, stdout } = await inbots(["listen", "status"]);
  assert.equal(code, 1);
  assert.ok(stdout.startsWith("Not running.\n"), stdout);
});
