import assert from "node:assert/strict";
import type { DebugFields, DebugLog } from "../../src/ports/debug-log.ts";

export type RecordedDebugEvent = { event: string; fields: DebugFields };

export type FakeDebugLog = {
  log: DebugLog;
  events: RecordedDebugEvent[];
  // Fails the test if any secret appears in any event name or field value.
  assertNoSecrets(values: string[]): void;
};

export function fakeDebugLog(): FakeDebugLog {
  const events: RecordedDebugEvent[] = [];
  return {
    log: (event, fields = {}) => void events.push({ event, fields }),
    events,
    assertNoSecrets(values) {
      // The raw strings, not JSON.stringify(events): JSON escapes `"` and `\`, so a
      // secret holding one would slip past `includes`.
      const logged = events.flatMap(({ event, fields }) => [event, ...Object.values(fields).map(String)]);
      for (const value of values) {
        assert.ok(value.length > 0, "assertNoSecrets was given an empty value");
        assert.ok(!logged.some((text) => text.includes(value)), "a secret appeared in a debug event");
      }
    },
  };
}
