import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFailure, type SharedFailure } from "../../../src/adapters/driving/cli/failure-output.ts";

function write(failure: SharedFailure, options: { json?: boolean; unavailableNote?: string } = {}) {
  const err: string[] = [];
  const out: string[] = [];
  const code = writeFailure({ writeOut: (text) => void out.push(text), writeErr: (text) => void err.push(text) }, failure, {
    json: options.json ?? false,
    retryCommand: "inbots agent create bot --workspace w1",
    ...(options.unavailableNote === undefined ? {} : { unavailableNote: options.unavailableNote }),
  });
  return { code, out: out.join(""), err: err.join("") };
}

test("unavailable names the caller's retry command, and adds the caller's note after the headline", () => {
  const unavailable: SharedFailure = { status: "failed", failure: { type: "unavailable", reason: "connection refused" } };
  assert.deepEqual(write(unavailable, { unavailableNote: "No agent was created." }), {
    code: 1,
    out: "",
    err: "Can't reach Inbots (connection refused). No agent was created.\n\nTo try again, run:\n  inbots agent create bot --workspace w1\n",
  });
  assert.equal(write(unavailable).err.split("\n")[0], "Can't reach Inbots (connection refused).");
});

test("--json writes exactly one line of {ok:false, reason, message} on stderr and nothing on stdout", () => {
  const { code, out, err } = write({ status: "sign_in_unreadable", reason: 'a "quoted"\nreason' }, { json: true });
  assert.equal(code, 1);
  assert.equal(out, "");
  assert.equal(err.split("\n").length, 2, "one line plus its newline, even when the reason holds a newline");
  assert.deepEqual(JSON.parse(err), { ok: false, reason: "sign_in_unreadable", message: `Can't read your Inbots sign-in (a "quoted"\nreason).` });
});
