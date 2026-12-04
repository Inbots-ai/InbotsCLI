#!/usr/bin/env node
import { MINIMUM_NODE_MAJOR, unsupportedNodeMessage } from "./node-version-check.ts";

// A keychain call that lost its timeout race is native work Node can't cancel, and
// it keeps the process alive. This unref'd timer ends the process if anything is
// still running this long after main returns; a clean run exits before it fires.
const EXIT_GRACE_MS = 1_000;

const message = unsupportedNodeMessage(process.versions.node, MINIMUM_NODE_MAJOR);
if (message !== undefined) {
  process.stderr.write(message);
  process.exitCode = 1;
} else {
  // Dynamic on purpose: a static import would evaluate main.ts and everything it
  // imports before the version check, so a newer built-in could crash first.
  const { main } = await import("./main.ts");
  process.exitCode = await main(process.argv.slice(2), {
    writeOut: (text) => process.stdout.write(text),
    writeErr: (text) => process.stderr.write(text),
  });
  setTimeout(() => process.exit(), EXIT_GRACE_MS).unref();
}
