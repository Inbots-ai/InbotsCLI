// Where secrets live, by name. Every method throws an Error whose message is the
// reason (where it failed and how to fix it), or an AbortError when the signal fires.

export interface SecretStore {
  read(name: string, signal: AbortSignal): Promise<StoredSecret | undefined>; // undefined: nothing stored
  write(name: string, secret: string, signal: AbortSignal): Promise<SecretLocation>;
  remove(name: string, signal: AbortSignal): Promise<void>; // nothing stored is fine
}

export type StoredSecret = { secret: string; location: SecretLocation };

export type SecretLocation = { type: "keychain" } | { type: "file"; path: string };
