// The SecretStore main.ts uses: it tries its stores in order (today the keychain,
// then the file) and keeps one copy of each secret across them, because a
// machine's keychain can come and go (a desktop session versus SSH).
import type { DebugLog } from "../../../ports/debug-log.ts";
import type { SecretLocation, SecretStore } from "../../../ports/secret-store.ts";

// Thrown by a store that doesn't exist on this machine, and the only error the
// picker skips. A timeout or a denied prompt is a real failure, never a skip, so a
// locked keychain can't quietly switch to the file. A class because the picker
// recognises it with instanceof; ports can't hold it (ports-types-only).
export class SecretStoreUnavailableError extends Error {
  override name = "SecretStoreUnavailableError";
}

export function createSecretStorePicker(
  stores: readonly { name: string; store: SecretStore }[],
  warn: (text: string) => void,
  debug: DebugLog,
): SecretStore {
  return {
    async read(name, signal) {
      const skipped: string[] = [];
      let lastUnavailable: SecretStoreUnavailableError | undefined;
      for (const { name: storeName, store } of stores) {
        try {
          const stored = await store.read(name, signal);
          if (stored === undefined) continue;
          debug("secrets.read", { from: storeName, skipped: skipped.join(",") });
          return stored;
        } catch (error) {
          if (!(error instanceof SecretStoreUnavailableError)) throw error;
          skipped.push(storeName);
          lastUnavailable = error;
        }
      }
      debug("secrets.read", { from: "none", skipped: skipped.join(",") });
      if (lastUnavailable !== undefined && skipped.length === stores.length) throw lastUnavailable;
      return undefined;
    },

    async write(name, secret, signal) {
      const skipped: string[] = [];
      let lastUnavailable: SecretStoreUnavailableError | undefined;
      for (const [index, { name: storeName, store }] of stores.entries()) {
        let location: SecretLocation;
        try {
          location = await store.write(name, secret, signal);
        } catch (error) {
          if (!(error instanceof SecretStoreUnavailableError)) throw error;
          skipped.push(storeName);
          lastUnavailable = error;
          continue;
        }
        const cleanup = await removeOlderCopies(stores.slice(index + 1), name, location, signal);
        debug("secrets.write", { to: storeName, skipped: skipped.join(","), cleanup });
        return location;
      }
      throw lastUnavailable ?? new SecretStoreUnavailableError("no secret store is configured");
    },

    async remove(name, signal) {
      let firstFailure: unknown;
      for (const { store } of stores) {
        try {
          await store.remove(name, signal);
        } catch (error) {
          if (!(error instanceof SecretStoreUnavailableError)) firstFailure ??= error;
        }
      }
      debug("secrets.remove", { result: firstFailure === undefined ? "ok" : "failed" });
      if (firstFailure !== undefined) throw firstFailure;
    },
  };

  // Once the write has worked, a failed cleanup only warns. Throwing would make
  // login revoke a token that's already saved, and leave a dead token stored.
  async function removeOlderCopies(
    later: readonly { store: SecretStore }[],
    name: string,
    savedTo: SecretLocation,
    signal: AbortSignal,
  ): Promise<"ok" | "failed" | "none"> {
    if (later.length === 0) return "none";
    let cleanup: "ok" | "failed" = "ok";
    for (const { store } of later) {
      try {
        await store.remove(name, signal);
      } catch (error) {
        if (error instanceof SecretStoreUnavailableError) continue;
        cleanup = "failed";
        const reason = error instanceof Error ? error.message : String(error);
        warn(`Saved to ${describeLocation(savedTo)}, but couldn't remove an older copy (${reason}).\n`);
      }
    }
    return cleanup;
  }
}

function describeLocation(location: SecretLocation): string {
  return location.type === "keychain" ? "the system keychain" : location.path;
}
