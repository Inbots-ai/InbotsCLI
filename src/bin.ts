#!/usr/bin/env node
import { MINIMUM_NODE_MAJOR, nodeVersionProblem } from "./node-version.ts";

const problem = nodeVersionProblem(process.versions.node, MINIMUM_NODE_MAJOR);
if (problem !== undefined) {
  process.stderr.write(problem);
  process.exitCode = 1;
} else {
  // Dynamic on purpose: a static import would evaluate main.ts and everything it
  // imports before the version check, so a newer built-in could crash first.
  const { main } = await import("./main.ts");
  process.exitCode = await main(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
