import { test } from "node:test";
import assert from "node:assert/strict";
import { MINIMUM_NODE_MAJOR, unsupportedNodeMessage } from "../../src/node-version-check.ts";

test("an older Node gets a message naming the required and current versions and the command to run", () => {
  assert.equal(
    unsupportedNodeMessage("22.12.0", 24),
    "inbots needs Node 24 or newer; this is Node 22.12.0.\n\nTo fix, run:\n  nvm install 24\n",
  );
});

test("the minimum version itself and newer ones get no message, and the minimum is 24", () => {
  assert.equal(MINIMUM_NODE_MAJOR, 24);
  assert.equal(unsupportedNodeMessage("24.0.0", 24), undefined);
  assert.equal(unsupportedNodeMessage("26.13.1", 24), undefined);
  assert.equal(unsupportedNodeMessage(`${MINIMUM_NODE_MAJOR}.0.0`, MINIMUM_NODE_MAJOR), undefined);
});
