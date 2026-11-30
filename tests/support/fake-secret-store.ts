// Takes the secret stores' place in core tests: an in-memory store that records its calls and can be
// told to fail. No keychain, no disk.
import type { SecretLocation, SecretStore } from "../../src/ports/secret-store.ts";

export type SecretStoreCall = { method: keyof SecretStore; name: string };

export type FakeSecretStore = SecretStore & {
  calls: SecretStoreCall[];
  secrets: Map<string, string>;
  /** Set to make the next calls of that method throw this error (an Error whose message is the reason). */
  fail: Partial<Record<keyof SecretStore, Error>>;
};

export function fakeSecretStore(
  initial: Record<string, string> = {},
  location: SecretLocation = { type: "keychain" },
): FakeSecretStore {
  const calls: SecretStoreCall[] = [];
  const secrets = new Map(Object.entries(initial));
  const fail: FakeSecretStore["fail"] = {};

  function record(method: keyof SecretStore, name: string, signal: AbortSignal): void {
    calls.push({ method, name });
    signal.throwIfAborted();
    const error = fail[method];
    if (error) throw error;
  }

  return {
    calls,
    secrets,
    fail,
    async read(name, signal) {
      record("read", name, signal);
      const secret = secrets.get(name);
      return secret === undefined ? undefined : { secret, location };
    },
    async write(name, secret, signal) {
      record("write", name, signal);
      secrets.set(name, secret);
      return location;
    },
    async remove(name, signal) {
      record("remove", name, signal);
      secrets.delete(name);
    },
  };
}
