// A type-level check: `npm run typecheck` fails here if ReadOnlyCorePorts ever lets a use case write or
// remove a secret, because each @ts-expect-error then has no error to expect. That's Harmit's "the CLI
// stores nothing about agents", enforced by the compiler.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadOnlyCorePorts } from "../../src/core/core-ports.ts";

function tryToStore(ports: ReadOnlyCorePorts, signal: AbortSignal): void {
  // @ts-expect-error: the workspace and agent use cases can only read the sign-in
  void ports.secrets.write("agent:research-bot", "inb_key", signal);
  // @ts-expect-error: nor remove it
  void ports.secrets.remove("cli-sign-in", signal);
}

test("ReadOnlyCorePorts offers only secrets.read (the real check is npm run typecheck)", () => {
  assert.equal(typeof tryToStore, "function");
});
