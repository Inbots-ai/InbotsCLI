# Inbots CLI

The `inbots` command: it signs a machine in to Inbots, sets up agents, receives their mail by webhook
(or polls), and hands new mail to the harness through `inbots check-updates`. It talks only to the
backend API, never to the MCP server, and never fetches a message body.

- Design: [CLI page](https://claude.ai/artifact/S8E3Vz4FuC2SEQnoksPmkY), and the
  [sign-in page](https://claude.ai/artifact/NyB4CyrPjJE3tQauKJUnGw) for `auth login` / `auth logout`.

## Layout and the dependency rule

```
src/
  bin.ts                     process entry: checks the Node version, then loads main; holds the exit guard
  node-version-check.ts      the minimum Node and the check; imports nothing
  main.ts                    wiring only: Ctrl-C, builds the adapters lazily, the command table
  core/                      business logic
    core-ports.ts            CorePorts and ReadOnlyCorePorts, for the auth, workspace and create-agent use cases
    stored-cli-sign-in.ts    the stored sign-in's format and readCliSignIn; shared by every group
    signing-secret-name.ts   agent:<id>:webhook, the name an agent's signing secret is stored under
    listener-address.ts      hookUrl: the listener URL an agent's webhook points at
    auth/                    login.ts, logout.ts
    workspace/               list-workspaces.ts
    agent/                   create-agent.ts, find-agent.ts, list-agents.ts, set-up-agent.ts
    networking/              listen.ts, receive-event.ts, listen-status.ts
    harness/                 dequeue-agent-events.ts; check-updates and the session guard (later)
  ports/                     interfaces and types only: inbots-api.ts, secret-store.ts, debug-log.ts,
                             agent.ts (the Agent type), agent-inbox.ts, listener-lock.ts
  adapters/
    driving/                 code that calls the core
      cli/                   command-dispatch.ts, failure-output.ts, table-output.ts, open-in-browser.ts,
                             stop-signals.ts
        commands/<group>/    one file per command, prefixed with its group, e.g. commands/auth/auth-login-command.ts
      http/                  hook-server.ts (webhook events in), control-server.ts (the lock's probe and stop)
    driven/                  code that fills a port: http-inbots-api.ts, stderr-debug-log.ts,
                             folder-agent-inbox.ts, file-listener-lock.ts
      secret-store/          a port with several implementations gets a folder
tests/
  support/                   import-boundary-rules.ts, fake-inbots-api.ts, fake-secret-store.ts,
                             fake-debug-log.ts, fake-inbots-server.ts, fake-agent-inbox.ts,
                             fake-listener-lock.ts, agent-inbox-contract.ts (run on the fake and the folder)
  unit/                      core and dispatch against the fakes, plus import-boundary-rules.test.ts
  adapters/                  adapters against a temp folder or fake-inbots-server; mirrors src/adapters
```

Folders appear when their first file does. `tests/unit/import-boundary-rules.test.ts` enforces five
rules, named in every violation:

- **core-imports.** A file in `src/core/` imports only `src/ports/`, other `src/core/` files and
  `node:crypto`. Not adapters, not `main.ts`, no other `node:` module, no package.
- **groups-apart.** The use-case groups `core/auth`, `core/workspace`, `core/agent`, `core/networking`
  and `core/harness` never import each other, and shared core files never import any of them.
- **ports-types-only.** A file in `src/ports/` imports only other ports and declares no runtime value
  (function, const/let/var, class, enum, namespace or a non-type default export), exported or not.
- **driving-not-driven.** A file in `src/adapters/driving/` never imports `src/adapters/driven/`, not even
  `import type`. Commands reach the server and the keychain only through the ports `main.ts` hands them.
- **driven-not-inward.** A file in `src/adapters/driven/` imports only ports, other driven files, `node:`
  modules and packages. Never core, a driving adapter or `main.ts`.

`main.ts` may import anything.

One more rule is checked by the compiler, not the test: a use case gets only the port functions it
calls. Each new use case declares its own ports type with `Pick` (`SetUpAgentPorts`, `ListenPorts`), so
one that must never write the sign-in takes `secrets: Pick<SecretStore, "read">`, and a write fails
`npm run typecheck`. The first use cases (workspace, create-agent) take `ReadOnlyCorePorts`, whose
`secrets` has only `read`; `tests/unit/read-only-secrets.test.ts` keeps it that way.

## When something gets its own file

A type, function, constant or class gets its own file only if it passes one of these tests. One yes is
enough; with none, it goes in the file of the code that uses it.

| Test | Passes: own file | Fails: stays with its user |
|------|------------------|----------------------------|
| 1. It stands on its own: someone would open it alone to understand or change one thing. | `login.ts`, `auth-logout-command.ts`, `ports/secret-store.ts` | `SecretStoreUnavailableError` means nothing without the picker, so it lives in `secret-store-picker.ts`. |
| 2. It changes for its own reasons: its usual edits don't force an edit next door. | `http-inbots-api.ts` changes with the server contract, `auth-command-messages.ts` with the wording. | The ROUTES table and zod schemas change only with `http-inbots-api.ts`, so they stay in it. |
| 3. It has, or deserves, its own test file. | `keychain-secret-store.ts`, `secret-store-picker.ts`, `open-in-browser.ts` | `KEYCHAIN_TIMEOUT_MS` is tested in the keychain store's tests, so it lives in that store. |
| 4. A structural reason forces it, written in a comment at the file's top. | `node-version-check.ts` must import nothing, so `bin.ts` can run it before anything else fails on an old Node. | "It might be reused later." No file is split out for reuse that doesn't exist yet. |

- Size isn't a test. A small file that passes stays; a big file holding two things that each pass is split.
- Groups count. Small things that belong together share one file: `ports/inbots-api.ts` holds the
  interface and all its result types.
- When unsure, keep it with its only user. Splitting later is cheap; scattered files aren't.

## Ports

- `InbotsApi`: the server boundary.
- `SecretStore`: the sign-in (keychain or credentials.json) and, as a second instance, the agents'
  signing secrets (always credentials.json).
- `DebugLog`.
- `AgentInbox`: the agents set up on this machine and their event queues (folders today, SQLite maybe).
- `ListenerLock`: the one listener per machine, its address and its last activity.

The `Agent` type sits in `ports/agent.ts`, because `InbotsApi` and `AgentInbox` both use it. Each port is an `interface` whose members are
functions, or a plain function type, with no classes and no DI container. A port is declared once and
never reopened by declaration merging. An adapter that needs more writes its own `interface … extends`
the port. Add a port only for something we may swap.

## Code

- Function declarations, no classes. Types and constants at the top of the file.
- Names say what the thing is. Adapters are "how + port": `http-inbots-api`, `keychain-secret-store`.
- Only erasable TypeScript (no `enum`, `namespace` or parameter properties), so Node runs `.ts` directly.
- Imports name the `.ts` file. Type-only imports use `import type`.
- A comment says why, never what.

## Core and globals

Core may call `fetch` and read `process` directly when it needs to, but only then. Prefer the
`InbotsApi` port for server calls, and pass values such as environment variables in as arguments, so
core tests can use the fakes.

## Where types live

There's no types folder.

- A type lives next to its first user.
- Port interfaces go in `src/ports/`.
- A type shared by several use-case groups moves to a shared core file such as `src/core/types.ts`.
- Shell types (`Io`, `Command`, `CommandGroup`) live in `src/adapters/driving/cli/command-dispatch.ts`,
  and core never imports them.
- Union variants are told apart by `type`, results by `ok`, domain states by `status`. Never `kind`.

## Output streams

stdout carries only the answer: help, the version, or a command's result, so `x=$(inbots …)` works.
Everything else goes to stderr: progress, prompts, warnings, errors and next steps.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | done, including help and version |
| 1 | a failure |
| 2 | a usage error: unknown command or bad argument |
| 130 | cancelled with Ctrl-C |

Never exit 0 after a failure. Work after the command, such as an update check, never changes the code.

## Error messages

One line saying what failed and its known cause, then a blank line, then the command to run next:

```
Can't reach the system keychain (no Secret Service found).

To fix, run:
  inbots doctor
```

Never "try again" alone, never a status code in the headline, never a stack trace.

## Tests

Every change ships with tests, each named with what it proves. Core tests run against the fakes in
`tests/support/` and assert the calls that happened; adapter tests run against a temp folder or
`fake-inbots-server.ts`. Tests that use `fakeDebugLog` end with `assertNoSecrets`.

## Debug output

`INBOTS_DEBUG=1` writes one line per event to stderr (`inbots debug <time> <area.what> key=value…`).
Core gets `DebugLog` through its ports and adapters take it in their options. Never log a token, device
or user code, stored secret, email, request or response body, or header.

## Never

- Print a key or token.
- Store a secret anywhere else. The CLI sign-in goes to the keychain, and only where a machine has none,
  to `~/.inbots/credentials.json` (0600), and the user is told. An agent's signing secret always goes to
  `credentials.json` under `agent:<id>:webhook`, because the listener reads it on every event.
- `npm publish`. Releases are Harmit's.
- Read the server's code anywhere but `origin/main`, or edit the server repo.

## Server

The production URL is hard-coded, and `INBOTS_API_URL` overrides it. Endpoint contracts come from the
app team as Markdown files. Server questions go to `tester-a`.

## Git

Work flows feature → `test` → `development` → `main`. Branch `feat/<step>-<agent>` from `origin/test`
and open the PR into `test`. cli-lead reviews and merges it, then merges `test` into `development` once
a step's PRs are merged and green on `test`. Nothing goes to `main` until Harmit says so, for that change.

## Git safety and setup

- No `git stash`, `reset --hard`, `checkout .`, `clean`, or force-push over an open PR.
- Node: users 24+, develop on 26 (`nvm install 26`), which runs `.ts` files directly.
- The build keeps `--target=node22` on purpose while `engines` says >=24: the bundle must still parse on an
  older Node so `bin.ts` can print the "needs Node 24" message and exit 1 (CI checks this on Node 22).
- Node never reads tsconfig, so `npm run typecheck` is the only type check.
- Before pushing: `npm ci && npm run typecheck && npm test && npm run build`.
