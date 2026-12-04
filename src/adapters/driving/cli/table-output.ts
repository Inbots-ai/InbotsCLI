// How the CLI lays out a table: padded columns under an upper-case header. Shared by workspace list, agent
// list and the listen tables, so they all line up the same way.

const COLUMN_GAP = "   ";
// Cells are user input: a newline or a terminal escape would break the table or the terminal itself.
const CONTROL_CHARACTER = /\p{C}/gu;

// ponytail: pads by UTF-16 length, so wide characters (CJK, emoji) in a cell shift that row; measure display
// width if users hit it.
/** Every column but the last is padded to its widest cell; control characters are escaped as \uXXXX. */
export function formatTable(header: string[], rows: string[][]): string {
  // Every row gets exactly header.length cells, so the lookups below never miss.
  const lines = [header, ...rows].map((row) => header.map((_, column) => escapeControlCharacters(row[column] ?? "")));
  const widths = header.map((_, column) => Math.max(...lines.map((row) => row[column]!.length)));
  const last = header.length - 1;
  return lines.map((row) => `${row.map((cell, column) => (column === last ? cell : cell.padEnd(widths[column]!))).join(COLUMN_GAP)}\n`).join("");
}

export function escapeControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTER, (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`);
}
