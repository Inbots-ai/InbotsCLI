import assert from "node:assert/strict";
import { test } from "node:test";
import { findBoundaryViolations, importSpecifiers, readSourceFiles, type SourceFile } from "../support/import-boundary-rules.ts";

const GROUPS = ["auth", "workspace", "agent", "networking", "harness"];

function violationsIn(path: string, source: string): string[] {
  return findBoundaryViolations([{ path, source }]);
}

function assertOneViolation(files: SourceFile[], expectedStart: string): void {
  const violations = findBoundaryViolations(files);
  assert.equal(violations.length, 1, `expected one violation, got ${JSON.stringify(violations)}`);
  assert.ok(violations[0]?.startsWith(expectedStart), `expected "${expectedStart}…", got "${violations[0]}"`);
}

test("reads every .ts file under src and finds no violations (it asserts src/main.ts and src/bin.ts were read, so a wrong folder can't pass)", () => {
  const files = readSourceFiles("src");
  const paths = files.map((file) => file.path);
  assert.ok(paths.includes("src/main.ts"), `src/main.ts not read; read ${JSON.stringify(paths)}`);
  assert.ok(paths.includes("src/bin.ts"), `src/bin.ts not read; read ${JSON.stringify(paths)}`);
  assert.deepEqual(findBoundaryViolations(files), []);
});

test("core importing ports, shared core files and node:crypto is allowed", () => {
  const source = [
    'import type { InbotsApi } from "../../ports/inbots-api.ts";',
    'import { addLines } from "../inbox.ts";',
    'import { takeNewLines } from "./update-text.ts";',
    'import { createHmac } from "node:crypto";',
  ].join("\n");
  assert.deepEqual(violationsIn("src/core/harness/check-updates.ts", source), []);
  assert.deepEqual(violationsIn("src/core/inbox.ts", 'import type { Inbox } from "../ports/local-store.ts";'), []);
});

test("core importing an adapter or main.ts is a violation", () => {
  assertOneViolation(
    [{ path: "src/core/auth/device-login.ts", source: '\n\nimport { httpInbotsApi } from "../../adapters/driven/http-inbots-api.ts";' }],
    "src/core/auth/device-login.ts:3 imports src/adapters/driven/http-inbots-api.ts",
  );
  assertOneViolation(
    [{ path: "src/core/diagnose.ts", source: 'import { commands } from "../main.ts";' }],
    "src/core/diagnose.ts:1 imports src/main.ts",
  );
});

test("a core file re-exporting an adapter is a violation", () => {
  assertOneViolation(
    [{ path: "src/core/inbox.ts", source: 'export { fileLocalStore } from "../adapters/driven/file-local-store.ts";' }],
    "src/core/inbox.ts:1 imports src/adapters/driven/file-local-store.ts",
  );
  assertOneViolation(
    [{ path: "src/core/inbox.ts", source: 'export * from "../adapters/driven/file-local-store.ts";' }],
    "src/core/inbox.ts:1 imports src/adapters/driven/file-local-store.ts",
  );
});

test("core importing an adapter's types with import type is a violation", () => {
  assertOneViolation(
    [{ path: "src/core/networking/listening.ts", source: 'import type { ServerOptions } from "../../adapters/driving/webhook-server.ts";' }],
    "src/core/networking/listening.ts:1 imports src/adapters/driving/webhook-server.ts",
  );
});

test("core importing node:fs, node:http or a package is a violation", () => {
  for (const specifier of ["node:fs", "node:http", "zod", "fs"]) {
    assertOneViolation(
      [{ path: "src/core/inbox.ts", source: `import * as x from "${specifier}";` }],
      `src/core/inbox.ts:1 imports ${specifier} (core-imports`,
    );
  }
});

test("each use-case group importing another is a violation (all 20 pairs, the six among auth, workspace and agent included)", () => {
  let pairs = 0;
  for (const from of GROUPS) {
    for (const to of GROUPS.filter((group) => group !== from)) {
      assertOneViolation(
        [{ path: `src/core/${from}/a.ts`, source: `import { b } from "../${to}/b.ts";` }],
        `src/core/${from}/a.ts:1 imports src/core/${to}/b.ts (groups-apart`,
      );
      pairs++;
    }
  }
  assert.equal(pairs, 20);
});

test("a shared core file importing a use-case group is a violation", () => {
  for (const group of GROUPS) {
    assertOneViolation(
      [{ path: "src/core/sync-inbox.ts", source: `import { x } from "./${group}/x.ts";` }],
      `src/core/sync-inbox.ts:1 imports src/core/${group}/x.ts (groups-apart`,
    );
  }
});

test("driving-not-driven: a driving adapter importing a driven one is a violation, import type included", () => {
  for (const clause of ["import { createHttpInbotsApi }", "import type { HttpInbotsApiOptions }"]) {
    assertOneViolation(
      [{ path: "src/adapters/driving/cli/commands/agent/agent-create-command.ts", source: `${clause} from "../../../../driven/http-inbots-api.ts";` }],
      "src/adapters/driving/cli/commands/agent/agent-create-command.ts:1 imports src/adapters/driven/http-inbots-api.ts (driving-not-driven",
    );
  }
});

test("a driving adapter importing core, ports, other driving files and node: modules is allowed", () => {
  const source = [
    'import { createAgent } from "../../../../../core/agent/create-agent.ts";',
    'import type { InbotsApi } from "../../../../../ports/inbots-api.ts";',
    'import type { Command } from "../../command-dispatch.ts";',
    'import { parseArgs } from "node:util";',
  ].join("\n");
  assert.deepEqual(violationsIn("src/adapters/driving/cli/commands/agent/agent-create-command.ts", source), []);
});

test("driven-not-inward: a driven adapter importing core, a driving adapter or main.ts is a violation", () => {
  for (const [specifier, target] of [
    ["../../core/stored-cli-sign-in.ts", "src/core/stored-cli-sign-in.ts"],
    ["../driving/cli/command-dispatch.ts", "src/adapters/driving/cli/command-dispatch.ts"],
    ["../../main.ts", "src/main.ts"],
  ]) {
    assertOneViolation(
      [{ path: "src/adapters/driven/http-inbots-api.ts", source: `import type { X } from "${specifier}";` }],
      `src/adapters/driven/http-inbots-api.ts:1 imports ${target} (driven-not-inward`,
    );
  }
});

test("a driven adapter importing ports, other driven files, node: modules and packages is allowed", () => {
  const source = [
    'import type { SecretStore } from "../../ports/secret-store.ts";',
    'import { fileSecretStore } from "./file-secret-store.ts";',
    'import { readFile } from "node:fs/promises";',
    'import * as z from "zod/mini";',
  ].join("\n");
  assert.deepEqual(violationsIn("src/adapters/driven/secret-store/secret-store-picker.ts", source), []);
});

test("main.ts may import anything", () => {
  const source = ['import { createHttpInbotsApi } from "./adapters/driven/http-inbots-api.ts";', 'import { login } from "./core/auth/login.ts";'].join("\n");
  assert.deepEqual(violationsIn("src/main.ts", source), []);
});

test("a port importing outside src/ports is a violation", () => {
  assert.deepEqual(violationsIn("src/ports/local-store.ts", 'import type { Inbox } from "./inbox-types.ts";'), []);
  assertOneViolation(
    [{ path: "src/ports/local-store.ts", source: 'import type { Inbox } from "../core/inbox.ts";' }],
    "src/ports/local-store.ts:1 imports src/core/inbox.ts (ports-types-only",
  );
  assertOneViolation(
    [{ path: "src/ports/local-store.ts", source: 'import type { z } from "zod";' }],
    "src/ports/local-store.ts:1 imports zod (ports-types-only",
  );
});

test("a port declaring a function or value is a violation", () => {
  const typesOnly = [
    'import type { Inbox } from "./local-store.ts";',
    "export interface SecretStore {",
    "  readCliToken(): string | null;",
    "}",
    "export type Ports = { secrets: SecretStore };",
    "export default interface Fallback { inbox: Inbox }",
  ].join("\n");
  assert.deepEqual(violationsIn("src/ports/secret-store.ts", typesOnly), []);
  for (const [declaration, kind] of [
    ["export function makeStore() {}", "function"],
    ["export async function load() {}", "function"],
    ["export const NAME = 'x';", "const"],
    ["export let count = 0;", "let"],
    ["export class Store {}", "class"],
    ["export abstract class Api {}", "class"],
    ["export default { ping() {} };", "default export"],
    ["const api = 1;\nexport { api };", "const"],
  ]) {
    assertOneViolation(
      [{ path: "src/ports/secret-store.ts", source: `\n${declaration}` }],
      `src/ports/secret-store.ts:2 declares a runtime ${kind} (ports-types-only`,
    );
  }
});

test("a port mentioning export const in a comment or string is not a violation", () => {
  const source = [
    "// export const DEFAULT_PORT = 7777 lives in the adapter, not here",
    "/* export function makeStore() */",
    'export type Note = { text: "export const x = 1" };',
    "export type Example = `export class ${string}`;",
    'export type Quoted = { text: "say \\"export const\\" twice" };',
    "export type Multi = `line one",
    "export let y = 1`;",
  ].join("\n");
  assert.deepEqual(violationsIn("src/ports/local-store.ts", source), []);
});

test("core calling fetch or reading process.env is not a violation", () => {
  const source = [
    "export async function sync(url: string) {",
    "  const token = process.env.INBOTS_TOKEN;",
    "  return await fetch(url, { headers: { authorization: `Bearer ${token}` } });",
    "}",
    "const get = globalThis.fetch;",
  ].join("\n");
  assert.deepEqual(violationsIn("src/core/sync-inbox.ts", source), []);
});

test("a violation names the line of the import, not of an export list above it", () => {
  assertOneViolation(
    [{ path: "src/core/inbox.ts", source: 'export { a }\nimport y from "../adapters/y.ts";' }],
    "src/core/inbox.ts:2 imports src/adapters/y.ts",
  );
});

test("importSpecifiers finds static, multi-line, type-only, re-export (including export type … from), side-effect and dynamic imports", () => {
  const source = [
    'import a from "./static.ts";',
    "import {",
    "  b,",
    "  c as d,",
    '} from "./multi-line.ts";',
    'import type { E } from "./type-only.ts";',
    'import { type F, g } from "./inline-type.ts";',
    'export { h } from "./re-export.ts";',
    'export * as ns from "./re-export-all.ts";',
    'export type { I } from "./export-type.ts";',
    'import "./side-effect.ts";',
    'const m = await import("./dynamic.ts");',
    "export function notAnImport() {}",
    'const fromWord = "from";',
  ].join("\n");
  assert.deepEqual(importSpecifiers(source), [
    "./static.ts",
    "./multi-line.ts",
    "./type-only.ts",
    "./inline-type.ts",
    "./re-export.ts",
    "./re-export-all.ts",
    "./export-type.ts",
    "./side-effect.ts",
    "./dynamic.ts",
  ]);
});

test("importSpecifiers ignores a commented-out import", () => {
  const source = [
    '// import { old } from "./line-comment.ts";',
    '/* import { older } from "./block-comment.ts"; */',
    "/*",
    ' import "./multi-line-comment.ts";',
    "*/",
    'import { kept } from "./kept.ts";',
  ].join("\n");
  assert.deepEqual(importSpecifiers(source), ["./kept.ts"]);
});
