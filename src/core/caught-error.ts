// What core needs to know about a caught error: whether it was Ctrl-C or a deadline (AbortError, which is
// rethrown or reported as such), its message for a debug line, and the words for an error it can't name.
// Shared by every core use case that catches.

// What a user reads for an error core can't put in plain words; the full message goes to debug.
export const UNEXPECTED_ERROR = "an unexpected error (INBOTS_DEBUG=1 shows it)";

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
