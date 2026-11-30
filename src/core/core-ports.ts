// The ports every use case receives. Shared core, because the auth, workspace and agent groups all take
// them and may not import each other.
import type { DebugLog } from "../ports/debug-log.ts";
import type { InbotsApi } from "../ports/inbots-api.ts";
import type { SecretStore } from "../ports/secret-store.ts";

export type CorePorts = { api: InbotsApi; secrets: SecretStore; debug: DebugLog };

// For use cases that must store nothing: writing an agent key, or anything else, doesn't compile.
export type ReadOnlyCorePorts = Omit<CorePorts, "secrets"> & { secrets: Pick<SecretStore, "read"> };
