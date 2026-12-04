# Working agreement

Every agent and every person reads this file before changing the repo. If a request conflicts with this file, stop and ask the owner.

The owner is the repo maintainer, @XuechunHHH. Ask the owner in the pull request or in an issue.

## What Commons is

Commons is an open-source, local-first memory for small teams and their AI agents. Every agent on a project reads and writes one shared project memory that lives on each teammate's machine or in their browser, and teammates sync it end-to-end encrypted, so no server can read it.

Each project's memory is one Relate file (`.rl`). The browser uses Relate's WebAssembly build, Node uses its Node.js build, and code reads and writes the file with Cypher.

These tenets are rules. No change may break them.

1. No server reads project data. Relays and storage hold only encrypted data. A change must never send readable project data to a server.
2. Private by default. Nothing leaves the user's machine unless the user, or a rule the user set, shares it.
3. Facts need sources. Every fact records where it came from, such as a file, a URL, or command output. A change must not let a fact be stored without its source.
4. No activity tracking. Commons records the work itself (tasks, claims, facts, decisions) but never when people work, how long, or how much.
5. Keep the real history. When a decision changes, the old decision stays and links to the new one with the reason. A change must not delete or rewrite history.

## The workflow for every change

The product has one high-level design (HLD) and one low-level design (LLD) per piece of work. Each LLD is numbered, such as LLD-02. The maintainer keeps the HLD and the LLDs outside the repo. Every pull request names its LLD and summarizes the LLD's requirements in its description, so a reviewer can check the change without opening the LLD.

1. An LLD exists for the change, with requirements, design, tests, and tasks. If the design must change, the maintainer updates the LLD and the HLD in the same step.
2. Branch from `main` and name the branch `lld-NN-short-name`, where `NN` is the LLD number.
3. Write the code and its tests together.
4. Run `npm run check` locally and make it pass.
5. Open a pull request that is ready for review, not a draft. Its description has four parts:
   - Problem.
   - Decisions.
   - Testing, with the evidence. List the commands you ran and their results.
   - Safety and rollback.
6. Four AI reviewer agents, each starting with fresh context, review the pull request: a line-by-line reviewer, a senior design reviewer, a security reviewer, and a product and docs reviewer. Fix blocking findings before merge. Put non-blocking findings into the next pull request.
7. The lead agent squash-merges once CI is green and nothing blocks. The owner can stop any merge.
8. List the LLD tasks the change completes in the pull request, so the maintainer can mark them done.

A small fix with no design impact does not need a new LLD. Name its branch `fix-short-name`, and cite the LLD it touches in the pull request.

## Ask the owner first

Some changes are hard to undo or affect people outside the repo. Ask the owner, and wait for a yes, before any of these:

- deploying anything that is reachable from the internet;
- changing the repo's visibility or license;
- adding a dependency that is not MIT, Apache-2.0, BSD, or ISC licensed;
- adding a dependency that needs an install script, because `.npmrc` sets `ignore-scripts=true`;
- replacing Relate or adding a second database;
- changing the encryption design;
- changing a tenet;
- spending money.

## Code rules

- Write TypeScript in strict mode, as ES modules only.
- Use named exports. Do not use default exports. Tool config files that match `*.config.ts` are the only exception.
- Import what you use at the top of the file. Do not write inline fully qualified names.
- Write tests with vitest. Lint and format with biome.
- Put each named constant in the module that owns it, and import it everywhere else. Do not copy the literal value.
- Keep `packages/core` free of Node.js modules, because the browser runs it too. Biome fails on a Node.js import there, and its build has no Node types.
- Do not commit secrets or API keys.
- Do not commit hostnames, links, or names from any private system. `npm run check` fails if a tracked path, a tracked file, or a commit message on the branch contains a term from the denylist. The denylist itself is a CI secret and is never in the repo.
- Install packages only from the public npm registry. The lockfile check fails on any other registry.

## Security rules

- Every listener binds to `127.0.0.1` by default. Any other address needs an explicit flag from the user and prints a warning. Never default to `0.0.0.0`.
- Never log tokens, keys, or decrypted project data.
- Every new dependency, dev dependencies included, gets a license check. Add each new runtime dependency to `THIRD_PARTY_NOTICES.md` in the same pull request.
- Workflows never use `pull_request_target`, and never use `workflow_run` with code from a pull request.
- Workflows set `permissions: contents: read` at the top. A job that needs more asks for it in that job only.
- Pin every action to a full commit SHA, with the version in a comment.
- Pass `github.event.*` values to a step through `env:`. Never write them inline in `run:`.
- Commit with your GitHub noreply email. Keep private names out of commit messages, branch names, and pull request text.

## Adding a package

- Put libraries in `packages/` and apps in `apps/`. Each one has a `tsconfig.json` that extends `tsconfig.base.json`.
- Add every tsconfig file of the package to the `references` in the root `tsconfig.json`. `npm run check` fails if one is missing.
- List each workspace dependency twice: in the package's tsconfig `references`, and in its `package.json` as `"@commons/core": "*"`.
- Follow the code rules above. Libraries stay on `"module": "NodeNext"`. Only `apps/web` may override to `"module": "ESNext"` and `"moduleResolution": "Bundler"`.
- Export TypeScript source under the `@commons/source` condition first, as `packages/core/package.json` does, so tests and type checks use source without a build.

## Test levels

- L1 is unit tests.
- L2 is integration tests that run several peers in one process.
- L3 is browser tests with Playwright, once the web app exists.

Every pull request states the highest level it reached.

## Commands

- `npm run check` runs the lockfile check, the references check, `tsc -b`, `biome check .`, `vitest run`, and the denylist check.
- `npm run check:lockfile` checks that every package in `package-lock.json` resolves from `https://registry.npmjs.org/` with a sha512 integrity hash. CI runs it before `npm ci`.
- `npm run check:references` checks that the root `tsconfig.json` references every package tsconfig.
- `npm run check:denylist` reads the terms from the `DENYLIST` environment variable, or from the untracked file `.git/info/denylist`. Without either, it fails in CI and skips locally and on pull requests from forks.

CI runs on Node 22 and Node 24, on every pull request and on every push to `main`.

## Decisions

- TypeScript 7 ships only the native compiler, without the JavaScript compiler API. A tool that needs that API gets an aliased `typescript5` dev dependency.
