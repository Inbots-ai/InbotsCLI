// inbots auth logout: runs core logout and prints what happened.
import { parseArgs } from "node:util";
import type { CorePorts } from "../../../../../core/core-ports.ts";
import { logout } from "../../../../../core/auth/logout.ts";
import type { Command } from "../../command-dispatch.ts";
import { logoutOutcomeText } from "./auth-command-messages.ts";

const USAGE = "Usage: inbots auth logout [options]";

export function createAuthLogoutCommand(deps: { ports: () => CorePorts }): Command {
  return {
    summary: "Revoke this machine's sign-in and remove it",
    usage: USAGE,
    example: "inbots auth logout",
    async run(args, io, signal) {
      parseArgs({ args, options: {}, allowPositionals: false, strict: true });
      const outcome = await logout(deps.ports(), signal);
      io.writeErr(logoutOutcomeText(outcome));
      return outcome.status === "failed" ? 1 : 0;
    },
  };
}
