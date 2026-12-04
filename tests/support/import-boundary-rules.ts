// The hexagonal rules, checked on source text. A regex walk, not a parser: our imports name the .ts
// file and there are no path aliases, so resolving an import is a path join. See the repo CLAUDE.md.
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

export type SourceFile = { path: string; source: string };

type FoundImport = { specifier: string; index: number };

const USE_CASE_GROUPS = ["auth", "workspace", "agent", "networking", "harness"];
const BUILTINS_ALLOWED_IN_CORE = ["node:crypto"];

// Import clauses hold only names, braces, commas, `*`, `as` and `type`, so the clause can span lines but
// never a `(`, `=` or quote, and never another `import`/`export`. That keeps `export function f() {}` and
// `export { a }` from running on into a later `from "…"` and reporting the wrong line.
const STATIC_IMPORT = /\b(?:import|export)\b(?:(?!\b(?:import|export)\b)[\w\s{},*$])*?\bfrom\s*(["'])([^"'\n]+)\1/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*(["'])([^"'\n]+)\1/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
// Any runtime declaration, exported or not (`const a = 1; export { a }`), and any default export that
// isn't a type. Runs on comment- and string-blanked source.
const RUNTIME_DECLARATION = /\b(function|const|let|var|class|enum|namespace)\b|\bexport\s+default\s+(?!interface\b|type\b)/g;

/** Every .ts file under `dir`, with `path` as `dir` plus the file's relative path, using `/`. */
export function readSourceFiles(dir: string): SourceFile[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((entry) => entry.endsWith(".ts"))
    .map((entry) => {
      const path = posix.join(dir.split("\\").join("/"), entry.split("\\").join("/"));
      return { path, source: readFileSync(path, "utf8") };
    });
}

export function importSpecifiers(source: string): string[] {
  return findImports(source).map((found) => found.specifier);
}

/** One line per broken rule, as `path:line what (rule-name: what it says)`. Empty means the tree is clean. */
export function findBoundaryViolations(files: SourceFile[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const checkImport = importRuleFor(file.path);
    if (checkImport === undefined) continue;

    for (const found of findImports(file.source)) {
      const target = resolveImport(file.path, found.specifier);
      const broken = checkImport(file.path, target);
      if (broken) violations.push(`${file.path}:${lineNumberAt(file.source, found.index)} imports ${target} (${broken})`);
    }

    // Core may use fetch and process directly (Harmit), so only ports get a check beyond imports.
    if (file.path.startsWith("src/ports/")) {
      const code = blankCommentsAndStrings(file.source);
      for (const match of code.matchAll(RUNTIME_DECLARATION)) {
        const what = match[1] ?? "default export";
        violations.push(`${file.path}:${lineNumberAt(code, match.index)} declares a runtime ${what} (ports-types-only: ports are types only)`);
      }
    }
  }
  return violations;
}

/** Each checked folder's import rule: it returns the broken rule's text, or undefined when the import is fine. */
type ImportRule = (fromPath: string, target: string) => string | undefined;

function importRuleFor(path: string): ImportRule | undefined {
  if (path.startsWith("src/ports/")) return portsImport;
  if (path.startsWith("src/core/")) return coreImport;
  if (path.startsWith("src/adapters/driving/")) return drivingImport;
  if (path.startsWith("src/adapters/driven/")) return drivenImport;
  return undefined; // main.ts and bin.ts may import anything
}

function portsImport(_fromPath: string, target: string): string | undefined {
  return target.startsWith("src/ports/") ? undefined : "ports-types-only: ports import only ports";
}

function coreImport(fromPath: string, target: string): string | undefined {
  if (!isAllowedInCore(target)) return "core-imports: core reaches out only through ports";
  const targetGroup = useCaseGroupOf(target);
  return targetGroup !== undefined && targetGroup !== useCaseGroupOf(fromPath)
    ? `groups-apart: ${USE_CASE_GROUPS.join(", ")} stay apart`
    : undefined;
}

function drivingImport(_fromPath: string, target: string): string | undefined {
  return target.startsWith("src/adapters/driven/")
    ? "driving-not-driven: commands reach driven adapters only through the ports main.ts hands them"
    : undefined;
}

function drivenImport(_fromPath: string, target: string): string | undefined {
  const inward = target.startsWith("src/core/") || target.startsWith("src/adapters/driving/") || target === "src/main.ts";
  return inward ? "driven-not-inward: a driven adapter fills a port and knows nothing else" : undefined;
}

function findImports(source: string): FoundImport[] {
  // Comments are blanked so a commented-out import isn't counted; strings stay, they hold the specifiers.
  const code = blankComments(source);
  const found: FoundImport[] = [];
  for (const pattern of [STATIC_IMPORT, SIDE_EFFECT_IMPORT, DYNAMIC_IMPORT]) {
    for (const match of code.matchAll(pattern)) found.push({ specifier: match[2] ?? "", index: match.index });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** core-imports: another src/core or src/ports file, or an allowed builtin. Never an adapter, main.ts or a package. */
function isAllowedInCore(target: string): boolean {
  const isInSrc = target.startsWith("src/");
  return isInSrc ? target.startsWith("src/ports/") || target.startsWith("src/core/") : BUILTINS_ALLOWED_IN_CORE.includes(target);
}

function resolveImport(fromPath: string, specifier: string): string {
  return specifier.startsWith(".") ? posix.normalize(posix.join(posix.dirname(fromPath), specifier)) : specifier;
}

/** "auth" for src/core/auth/x.ts; undefined for a shared core file or anything outside src/core. */
function useCaseGroupOf(path: string): string | undefined {
  const [, group, ...rest] = path.slice("src/".length).split("/");
  return path.startsWith("src/core/") && rest.length > 0 && group !== undefined && USE_CASE_GROUPS.includes(group)
    ? group
    : undefined;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
  return line;
}

function blankComments(source: string): string {
  return blankOut(source, false);
}

function blankCommentsAndStrings(source: string): string {
  return blankOut(source, true);
}

/**
 * Replaces comments, and with `strings` the contents of string and template literals, by spaces, keeping
 * every newline so indexes and line numbers still match the source.
 */
// ponytail: a template's ${…} is treated as literal text, and there's no regex-literal detection, so a
// backtick inside ${…} or a quote inside a /regex/ shifts string state. No rule reads code inside a
// template today; move to a tokenizer if one ever does, or a wrong or missing violation shows up.
function blankOut(source: string, strings: boolean): string {
  let out = "";
  let i = 0;
  const blank = (char: string) => (char === "\n" ? "\n" : " ");
  const literal = (char: string) => (strings ? blank(char) : char);
  while (i < source.length) {
    const char = source[i] ?? "";
    const next = source[i + 1];
    if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") out += blank(source[i++] ?? "");
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      while (i < stop) out += blank(source[i++] ?? "");
    } else if (char === '"' || char === "'" || char === "`") {
      out += char;
      i++;
      // Quotes end at a newline (an unterminated string); templates may span lines.
      while (i < source.length && source[i] !== char && (char === "`" || source[i] !== "\n")) {
        const length = source[i] === "\\" ? 2 : 1;
        for (let taken = 0; taken < length && i < source.length; taken++) out += literal(source[i++] ?? "");
      }
      if (source[i] === char) out += source[i++];
    } else {
      out += char;
      i++;
    }
  }
  return out;
}
