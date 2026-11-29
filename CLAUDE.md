# Inbots CLI

The `inbots` command: it signs a machine in to Inbots, sets up agents, receives their mail by webhook
(or polls), and hands new mail to the harness through `inbots check-updates`. It talks only to the
backend API, never to the MCP server, and never fetches a message body.

- Design: [CLI page](https://claude.ai/artifact/S8E3Vz4FuC2SEQnoksPmkY), and the
  [sign-in page](https://claude.ai/artifact/NyB4CyrPjJE3tQauKJUnGw) for `auth login` / `auth logout`.

## Layout and the dependency rule

```
src/
  bin.ts                 process entry: checks the Node version, then loads main
  node-version.ts        the minimum Node and the check; imports nothing
  main.ts                composition root: commands, help, dispatch; builds adapters and plugs them into ports
  core/                  business logic
    auth/                device login, agent setup
    networking/          webhooks, listening
    harness/             check-updates, session guard, update text
    *.ts                 shared core: inbox rules, syncInbox, diagnose
  ports/                 interfaces only: inbots-api.ts, secret-store.ts, local-store.ts
  adapters/
    driving/             code that calls the core
      cli/               one file per command
      hook/              check-updates (later one file per --harness)
      webhook-server.ts
      poll-timer.ts
    driven/              code that fills a port: http-inbots-api.ts, keychain-secret-store.ts, file-local-store.ts
tests/
  support/boundaries.ts  the boundary checker
  fakes.ts               fakePorts(): in-memory versions of the three ports
  unit/                  core against the fakes, plus boundaries.test.ts
  adapters/              adapters against a temp folder or a local port
```

Folders appear when their first file does. `tests/unit/boundaries.test.ts` enforces three rules:

1. **Core reaches out only through ports.** A file in `src/core/` imports only `src/ports/`, other
   `src/core/` files and `node:crypto`. Not adapters, not `main.ts`, no other `node:` module, no package.
2. **Use-case groups stay apart.** `core/auth`, `core/networking` and `core/harness` never import each
   other, and shared core files never import any of them.
3. **Ports are types only.** A file in `src/ports/` imports only other ports and declares no runtime
   value (`export function`, `const`, `let`, `class`).

Adapters may import each other and the core, and `main.ts` may import anything.

## Ports

Three: `InbotsApi`, `SecretStore`, `LocalStore`. Each is an `interface` whose members are functions,
with no classes and no DI container. A port is declared once and never reopened by declaration merging.
An adapter that needs more writes its own `interface … extends` the port. Add a port only for
something we may swap.

## Code

- Function declarations, no classes. Types and constants at the top of the file.
- Names say what the thing is. Adapters are "how + port": `http-inbots-api`, `keychain-secret-store`.
- Only erasable TypeScript (no `enum`, `namespace` or parameter properties), so Node runs `.ts` directly.
- Imports name the `.ts` file. Type-only imports use `import type`.
- A comment says why, never what.

## Core and globals

Core may call `fetch` and read `process` directly when it needs to, but only then. Prefer the
`InbotsApi` port for server calls, and pass values such as environment variables in as arguments, so
core tests can use `fakePorts()`.

## Where types live

There's no types folder.

- A type lives next to its first user.
- Port interfaces go in `src/ports/`.
- A type shared by several use-case groups moves to a shared core file such as `src/core/types.ts`.
- Shell types (`Io`, `Command`, `CommandGroup`) stay in `src/main.ts`, and core never imports them.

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

Every change ships with tests, each named with what it proves. Core tests run against `fakePorts()`,
adapter tests against a temp folder or a local port, and integration tests against a local server.

## Never

- Print a key or token.
- Write secrets outside the keychain.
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
- Development needs Node 26 (`nvm install 26`), which runs `.ts` files directly.
- Node never reads tsconfig, so `npm run typecheck` is the only type check.
- Before pushing: `npm ci && npm run typecheck && npm test && npm run build`.
