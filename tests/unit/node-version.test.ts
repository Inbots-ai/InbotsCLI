import { test } from "node:test";
import assert from "node:assert/strict";
import { MINIMUM_NODE_MAJOR, nodeVersionProblem } from "../../src/node-version.ts";

test("an older Node gets a message naming the required and current versions and the command to run", () => {
  const message = nodeVersionProblem("24.13.0", 26);
  assert.equal(
    message,
    "inbots needs Node 26 or newer; this is Node 24.13.0.\n\nTo fix, run:\n  nvm install 26\n",
  );
});

test("the minimum version itself and newer ones get no message", () => {
  assert.equal(nodeVersionProblem("26.0.0", 26), undefined);
  assert.equal(nodeVersionProblem("26.13.1", 26), undefined);
  assert.equal(nodeVersionProblem("27.2.0", 26), undefined);
  assert.equal(nodeVersionProblem(`${MINIMUM_NODE_MAJOR}.0.0`, MINIMUM_NODE_MAJOR), undefined);
});
