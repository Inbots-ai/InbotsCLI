import assert from "node:assert/strict";
import { test } from "node:test";
import { readSourceFiles } from "../support/import-boundary-rules.ts";

// Core and driven code write plain words only: the CLI owns every fix command, and paths go to debug.
// Comments may name paths; code may not. A comment is `//` at a line start or after whitespace, so a
// `https://` inside a string stays code.
// Known limits: it catches the literal text only, not a path built with join(), and a ` //` inside a string
// hides the rest of that line. Behaviour tests cover those.
const FORBIDDEN = ["inbots agent setup", "/.inbots/"];

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

test("no core or driven file writes a setup command or a ~/.inbots path in a message", () => {
  const files = readSourceFiles("src").filter((file) => file.path.startsWith("src/core/") || file.path.startsWith("src/adapters/driven/"));
  assert.ok(files.some((file) => file.path === "src/core/networking/receive-event.ts"), "the folders were read");
  const found = files.flatMap((file) => FORBIDDEN.filter((text) => codeOnly(file.source).includes(text)).map((text) => `${file.path}: ${text}`));
  assert.deepEqual(found, []);
});

test("the sweep strips comments but keeps strings, so it would catch a message", () => {
  assert.equal(codeOnly('// see ~/.inbots/agents\nconst a = "x"; // ~/.inbots/'), '\nconst a = "x"; ');
  assert.ok(codeOnly('throw new Error("run inbots agent setup a1")').includes("inbots agent setup"));
  assert.ok(codeOnly('fetch("https://x/.inbots/y")').includes("/.inbots/"));
});
