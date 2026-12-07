import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createFolderAgentInbox } from "../../../src/adapters/driven/folder-agent-inbox.ts";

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

test("agent events --wait --while-pid: the real isAlive and sleep end the wait once the watched process exits", async () => {
  const home = await mkdtemp(join(tmpdir(), "inbots-main-"));
  const signal = new AbortController().signal;
  const debug = () => {};
  await createFolderAgentInbox({ root: join(home, ".inbots", "agents"), debug }).saveAgent(
    { id: "a1", username: "research-bot", description: null, workspace: { id: "w1", name: "Research" }, webhookUrl: null },
    signal,
  );
  const watched = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1000)"]);
  const started = Date.now();
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [BIN, "agent", "events", "--agent", "a1", "--wait", "30", "--while-pid", String(watched.pid)],
      { env: { ...process.env, HOME: home, USERPROFILE: home, INBOTS_DEBUG: "" }, timeout: 15_000 },
    );
    assert.deepEqual({ stdout, stderr }, { stdout: "", stderr: "" });
    // At least most of the watched process's second (so it really waited), well short of --wait's 30 s.
    const took = Date.now() - started;
    assert.ok(took >= 500 && took < 10_000, `took ${took} ms`);
  } finally {
    watched.kill();
    await rm(home, { recursive: true, force: true });
  }
});
