// The DebugLog behind INBOTS_DEBUG=1: one greppable line per event, on stderr.
import type { DebugFields, DebugLog } from "../../ports/debug-log.ts";

// A value that could split or fake a line is written as a JSON string.
const NEEDS_QUOTING = /[\s"]/;

export const NO_DEBUG: DebugLog = () => {};

export function createStderrDebugLog(writeErr: (text: string) => void, now: () => Date): DebugLog {
  return (event, fields) => writeErr(`inbots debug ${now().toISOString()} ${event}${formatFields(fields)}\n`);
}

function formatFields(fields: DebugFields | undefined): string {
  if (fields === undefined) return "";
  return Object.entries(fields)
    .map(([key, value]) => {
      const text = String(value);
      return ` ${key}=${text === "" || NEEDS_QUOTING.test(text) ? JSON.stringify(text) : text}`;
    })
    .join("");
}
