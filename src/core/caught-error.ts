// What core needs to know about a caught error: whether it was Ctrl-C or a deadline (AbortError, which is
// rethrown or reported as such), and its message for a debug line. Shared by every core loop that catches.

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
