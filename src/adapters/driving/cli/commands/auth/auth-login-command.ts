// inbots auth login: runs core login and prints what happened. Text lives in
// auth-command-messages.ts; this file only parses, calls and maps to an exit code.
import { parseArgs } from "node:util";
import { login, type LoginOptions } from "../../../../../core/auth/login.ts";
import type { CorePorts } from "../../../../../core/core-ports.ts";
import type { Command } from "../../command-dispatch.ts";
import { codeReadyText, loginOutcomeText, STILL_TRYING_TEXT } from "./auth-command-messages.ts";

const USAGE = "Usage: inbots auth login [options]";

export function createAuthLoginCommand(deps: {
  ports: () => CorePorts;
  hostname: () => string;
  sleep: LoginOptions["sleep"];
  canOpenBrowser: boolean;
  openInBrowser: (url: string) => boolean;
}): Command {
  return {
    summary: "Sign this machine in to Inbots",
    usage: USAGE,
    options: [{ flags: "--no-browser", description: "Show the link and code, don't open a browser" }],
    example: "inbots auth login",
    async run(args, io, signal) {
      const { values } = parseArgs({
        args,
        options: { browser: { type: "boolean", default: true } },
        allowNegative: true,
        allowPositionals: false,
        strict: true,
      });
      const tryBrowser = values.browser && deps.canOpenBrowser;
      const outcome = await login(
        deps.ports(),
        {
          hostname: deps.hostname(),
          sleep: deps.sleep,
          onCodeReady: (code) => io.writeErr(codeReadyText(code, tryBrowser && deps.openInBrowser(code.verificationUri))),
          onStillTrying: () => io.writeErr(STILL_TRYING_TEXT),
        },
        signal,
      );
      io.writeErr(loginOutcomeText(outcome));
      return outcome.status === "failed" ? 1 : 0;
    },
  };
}
