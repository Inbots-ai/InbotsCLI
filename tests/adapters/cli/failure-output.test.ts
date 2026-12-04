import assert from "node:assert/strict";
import { test } from "node:test";
import { damagedAgentsText, setUpCommand, toSharedFailure, typedCommand, writeCommandFailure, writeFailure, type SharedFailure } from "../../../src/adapters/driving/cli/failure-output.ts";

function write(failure: SharedFailure, options: { json?: boolean; changeNote?: string } = {}) {
  const err: string[] = [];
  const out: string[] = [];
  const code = writeFailure({ writeOut: (text) => void out.push(text), writeErr: (text) => void err.push(text) }, failure, {
    json: options.json ?? false,
    retryCommand: "inbots agent create bot --workspace w1",
    ...(options.changeNote === undefined ? {} : { changeNote: options.changeNote }),
  });
  return { code, out: out.join(""), err: err.join("") };
}

test("unavailable names the caller's retry command, and adds the caller's note after the headline", () => {
  const unavailable: SharedFailure = { status: "failed", failure: { type: "unavailable", reason: "connection refused" } };
  assert.deepEqual(write(unavailable, { changeNote: "No agent was created." }), {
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

test("rejected gets the caller's note too, since what it says about the failed call holds after a 4xx as well", () => {
  const rejected: SharedFailure = { status: "failed", failure: { type: "rejected", reason: "HTTP 403: Forbidden" } };
  assert.equal(write(rejected, { changeNote: "No agent was created." }).err.split("\n")[0], "Inbots turned down the request (HTTP 403: Forbidden). No agent was created.");
});

test("writeCommandFailure: headline, blank line, label and command; or the headline alone; exit 1", () => {
  const err: string[] = [];
  const io = { writeOut: () => assert.fail("nothing on stdout"), writeErr: (text: string) => void err.push(text) };
  assert.equal(writeCommandFailure(io, false, { reason: "archived", headline: "It is archived.", recovery: { label: "Then run:", command: "inbots x" } }), 1);
  assert.equal(writeCommandFailure(io, false, { reason: "gone", headline: "It was removed." }), 1);
  assert.deepEqual(err, ["It is archived.\n\nThen run:\n  inbots x\n", "It was removed.\n"]);
});

test("writeCommandFailure with --json: one {ok:false, reason, message} line, without the recovery", () => {
  const err: string[] = [];
  writeCommandFailure({ writeOut: () => undefined, writeErr: (text) => void err.push(text) }, true, {
    reason: "refused:new_key",
    headline: "Inbots refused a new key.",
    recovery: { label: "To try again, run:", command: "inbots x" },
  });
  assert.deepEqual(err.map((line) => JSON.parse(line)), [{ ok: false, reason: "refused:new_key", message: "Inbots refused a new key." }]);
});

test("setUpCommand spells the setup command, with --new-key only when asked", () => {
  assert.equal(setUpCommand("a1"), "inbots agent setup --agent a1");
  assert.equal(setUpCommand("a1", true), "inbots agent setup --agent a1 --new-key");
});

test("damagedAgentsText: nothing for none, singular for one, plural with one command each for two", () => {
  assert.equal(damagedAgentsText([]), "");
  assert.equal(
    damagedAgentsText(["a1"]),
    "1 agent can't receive messages: its settings on this machine are damaged.\n\nTo fix it, set it up again:\n  inbots agent setup --agent a1\n",
  );
  assert.equal(
    damagedAgentsText(["a1", "a2"]),
    "2 agents can't receive messages: their settings on this machine are damaged.\n\nTo fix them, set each up again:\n" +
      "  inbots agent setup --agent a1\n  inbots agent setup --agent a2\n",
  );
});

test("toSharedFailure: a lost answer is unavailable; other failures and the sign-in outcomes pass through", () => {
  assert.deepEqual(toSharedFailure({ status: "failed", failure: { type: "outcome_unknown", reason: "timeout" } }), {
    status: "failed",
    failure: { type: "unavailable", reason: "timeout" },
  });
  assert.deepEqual(toSharedFailure({ status: "failed", failure: { type: "rejected", reason: "HTTP 403" } }), { status: "failed", failure: { type: "rejected", reason: "HTTP 403" } });
  assert.deepEqual(toSharedFailure({ status: "not_signed_in" }), { status: "not_signed_in" });
  assert.deepEqual(toSharedFailure({ status: "sign_in_unreadable", reason: "bad" }), { status: "sign_in_unreadable", reason: "bad" });
});

test("typedCommand: plain words as typed; anything else single-quoted, with a ' inside escaped", () => {
  assert.equal(typedCommand("inbots agent setup", ["--agent", "a1", "--new-key"]), "inbots agent setup --agent a1 --new-key");
  assert.equal(typedCommand("inbots agent create", ["--description", "it's $5 `now`"]), "inbots agent create --description 'it'\\''s $5 `now`'");
});
