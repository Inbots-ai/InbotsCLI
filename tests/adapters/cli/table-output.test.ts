import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTable } from "../../../src/adapters/driving/cli/table-output.ts";

test("pads every column but the last to its widest cell, 3 spaces apart, one line per row", () => {
  assert.equal(
    formatTable(["NAME", "ID", "ROLE"], [["Research", "w1", "owner"], ["Ops", "w22", "member"]]),
    "NAME       ID    ROLE\nResearch   w1    owner\nOps        w22   member\n",
  );
});

test("never cuts a cell: a long cell widens its column instead", () => {
  const long = "n".repeat(80);
  assert.equal(formatTable(["NAME", "ID"], [[long, "w1"]]).split("\n")[1], `${long}   w1`);
});

test("escapes control characters in any cell as \\uXXXX, so a newline or terminal escape can't break the table", () => {
  const table = formatTable(["NAME", "ID"], [["evil\nname\u001b[31m​", "w1"]]);
  const escaped = "evil\\u000aname\\u001b[31m\\u200b";
  assert.equal(table, `${"NAME".padEnd(escaped.length)}   ID\n${escaped}   w1\n`);
});

test("with no rows, only the header line", () => {
  assert.equal(formatTable(["WORKSPACE", "AGENT"], []), "WORKSPACE   AGENT\n");
});
