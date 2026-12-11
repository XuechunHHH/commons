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
5. Open a pull request from the template, ready for review, not a draft. Fill in every field: the LLD, its requirements, the tasks it completes, Problem, Decisions (including the license of each new dependency), Testing with evidence (each command and the result it printed), the highest test level, and Safety and rollback.
6. Four AI reviewer agents, each starting with fresh context, review the pull request: a line-by-line reviewer, a senior design reviewer, a security reviewer, and a product and docs reviewer. Fix blocking findings before merge. Put non-blocking findings into the next pull request.
7. The lead agent squash-merges once CI is green and nothing blocks. The owner can stop any merge.
8. After the merge, the maintainer marks the LLD tasks done.

The lead agent is the agent the owner assigned to the pull request.

A small fix with no design impact does not need a new LLD. Name its branch `fix-short-name`, and cite the LLD it touches in the pull request.

## Ask the owner first

Some changes are hard to undo or affect people outside the repo. Ask the owner, and wait for a yes, before any of these:

- deploying anything that is reachable from the internet;
- changing the repo's visibility or license. Before the repo goes public, run the one-time history scan, because the denylist check scans only the commits in a pull request or push:
  1. Fetch every ref GitHub will publish, pull request heads included: `git fetch origin --tags --prune '+refs/heads/*:refs/remotes/origin/*' '+refs/pull/*/head:refs/remotes/origin/pull/*'`.
  2. Run `npm run check:history`. It checks everything that any ref reaches: the metadata of every commit, the text of every file in every commit (so a term added and later removed is found), every annotated tag message, and every branch, tag, and other ref name. It skips binary files. It reads the denylist the same way as the denylist check, fails when it finds none, and prints ref numbers, short commit and object SHAs, and denylist line numbers, never a term or a path. `git log --all --find-object=<sha>` finds the commits that hold an object.
  3. Fix every finding first. A finding in old history means rewriting history, which needs the owner's yes.
  4. Review by hand what the scan does not cover: binary files, pull request titles, bodies, and comments, issues, and releases;
- adding a dependency that is not MIT, Apache-2.0, BSD, 0BSD, or ISC licensed. The owner has also approved (owner decisions of December 2026, relayed during #20, #26, and #31): OFL-1.1 for fonts; MPL-2.0 for dev-only tools such as axe-core, and for unmodified third-party components that ship with their notices, such as Eigen inside onnxruntime-web; and, as permissive licenses, BSL-1.0, CC0-1.0, CDLA-Permissive-2.0, Unicode-3.0, and Zlib, such as the Rust crates inside Relate's WebAssembly build. Their notices ship on the site's `/licenses/` page;
- adding a dependency that needs an install script, because `.npmrc` sets `ignore-scripts=true`. The owner has approved three exceptions: `protobufjs`, which `onnxruntime-web` pulls in, and `workerd` and `esbuild`, the dev dependencies that run and build the Worker relay in `apps/relay-worker`. Each declares an install script, which never runs because of that setting; workerd and esbuild take their binaries from their platform packages instead;
- replacing Relate or adding a second database;
- changing the encryption design;
- changing a tenet;
- spending money.

## Code rules

- Write TypeScript in strict mode, as ES modules only.
- Use named exports. Do not use default exports. Tool config files that match `*.config.ts` are one exception. The other, approved by the owner, is where a runtime requires one: the Worker entry `apps/relay-worker/src/entry.ts`, and the libsodium loader `apps/relay-worker/src/sodium-shim.ts` that stands in for a module imported by its default export. Each carries a `biome-ignore` comment that says why.
- Import what you use at the top of the file. Do not write inline fully qualified names.
- Write tests with vitest. Lint and format with biome.
- Put each named constant in the module that owns it, and import it everywhere else. Do not copy the literal value.
- Keep `packages/core` free of Node.js modules, because the browser runs it too. Biome fails on a Node.js import there, and its build has no Node types.
- A package or app is browser-safe when its `tsconfig.json` sets `compilerOptions.types` to a list without `"node"`, as `packages/core` does. Each browser-safe package needs a biome.json override that includes `<dir>/**` and sets `correctness.noNodejsModules` to `"error"`. `npm run check:browser-safe` fails if one is missing.
- Do not commit secrets or API keys.
- Do not commit hostnames, links, or names from any private system. The denylist check fails if a term from the denylist is in a tracked path or file, a commit on the branch or pushed to `main`, the branch name, or the pull request title or body. The denylist itself is a CI secret and is never in the repo.
- Install packages only from the public npm registry. The lockfile check fails on any other registry.

## Security rules

- Every listener binds to `127.0.0.1` by default. Any other address needs an explicit flag from the user and prints a warning. Never default to `0.0.0.0`.
- Never log tokens, keys, or decrypted project data.
- Every new dependency, dev dependencies included, gets a license check. State each new dependency's license in the pull request's Decisions section. Add each new runtime dependency to `THIRD_PARTY_NOTICES.md` in the same pull request.
- Workflows never use `pull_request_target`, and never use `workflow_run` with code from a pull request.
- Workflows set `permissions: contents: read` at the top. A job that needs more asks for it in that job only.
- Pin every action to a full commit SHA, with the version in a comment.
- Pass `github.event.*` values to a step through `env:`. Never write them inline in `run:`.
- Commit with your GitHub noreply email. Keep private names out of commit messages, branch names, and pull request text.

## Adding a package

- Put libraries in `packages/` and apps in `apps/`. Each one has a `tsconfig.json` that extends `tsconfig.base.json`.
- Add every tsconfig file of the package to the `references` in the root `tsconfig.json`. `npm run check` fails if one is missing.
- List each workspace dependency twice: in the package's tsconfig `references`, and in its `package.json` as `"@commons/core": "*"`. `npm run check` fails if the two lists differ.
- Follow the code rules above. Libraries stay on `"module": "NodeNext"`. Only `apps/web` may override to `"module": "ESNext"` and `"moduleResolution": "Bundler"`.
- Export TypeScript source under the `@commons/source` condition first, as `packages/core/package.json` does, so tests and type checks use source without a build.

## Test levels

- L1 is unit tests.
- L2 is integration tests that run several peers in one process.
- L3 is browser tests with Playwright, once the web app exists.

Every pull request states the highest level it reached.

## Commands

- `npm run check` runs `npm run check:code` and then the denylist check.
- `npm run check:code` runs the lockfile check, the references check, the browser-safe check, `tsc -b`, `biome check .`, and `vitest run`. `tsc -b` also type-checks the `.mjs` files in `scripts/` through `scripts/tsconfig.json`, so give their functions JSDoc types.
- `npm run check:lockfile` checks that the lockfile is version 2 or later, that every package resolves from `https://registry.npmjs.org/` with a sha512 integrity hash, and that every workspace link points under `packages/` or `apps/`. CI runs it before `npm ci`.
- `npm run check:references` checks that the root `tsconfig.json` references every package tsconfig and `scripts/tsconfig.json`, and that each package's `@commons/*` dependencies match the workspace packages its tsconfig files reference.
- `npm run check:browser-safe` checks that biome's Node.js import rule covers every browser-safe package.
- `npm run queries` writes `packages/core/src/queries/index.ts` from the `.cypher` files beside it, one string constant per file. Commit both. A test fails when the generated file is out of date.
- `npm run check:history` is the one-time history scan described under "Ask the owner first". It is not part of `npm run check`.
- `npm run check:denylist` reads the terms from the `DENYLIST` environment variable, or from the untracked file `.git/info/denylist`. Without either, it skips with exit 0 locally and on pull requests from forks, and fails on every other CI run. A local skip scans nothing and prints a warning, so ask the owner for `.git/info/denylist` before you push.

- `sh scripts/diagrams.sh` renders the PlantUML sources in `docs/architecture/` to SVG on this machine, with no PlantUML server. It needs the MIT-licensed PlantUML jar (`net.sourceforge.plantuml:plantuml-mit`), pinned by version and SHA-256 in the script, plus Java 17 and Graphviz. The jar is a dev-only tool and is never committed. Commit each `.puml` with its rendered `.svg`.

`.npmrc` sets `engine-strict=true`, so `npm ci` refuses a Node version outside `engines` in `package.json`. CI runs on Node 22 and Node 24, on every pull request and on every push to `main`. It runs the denylist check as its own step, so only that step sees the secret.

## Decisions

- 0BSD is an allowed license, like MIT (owner decision). `tslib`, which the AWS SDK uses, is 0BSD.
- `protobufjs` may declare an install script, as the one exception to the rule above (owner decision). `.npmrc` keeps `ignore-scripts=true`, so the script never runs.
- `workerd` and `esbuild` may declare install scripts too (owner decision, LLD-04). `.npmrc` keeps `ignore-scripts=true`, so neither script runs.
- `koffi`, which `@relate/relate` needs, may declare an install script (owner decision, Dec 10, PR #76). In the repo it never runs. A user who installs the published CLI from npm runs it: it checks koffi's prebuilt binary and builds from source only if that fails. `npm i -g --ignore-scripts @commons-memory/cli` also works.
- Wrangler, the Cloudflare deploy tool, is pinned in `deploy/` with its own lockfile (owner decision, #39). LGPL-3.0-or-later is allowed only for deploy-only tools that never ship in a build or a package, which today means sharp's prebuilt libvips packages that Wrangler pulls in. `fsevents`, in the same tree, may declare an install script. `deploy/.npmrc` keeps `ignore-scripts=true`, so it never runs.
- Two files may use a default export because their runtime requires it (owner decision, LLD-04): `apps/relay-worker/src/entry.ts` and `apps/relay-worker/src/sodium-shim.ts`.
- TypeScript 7 ships only the native compiler, without the JavaScript compiler API. A tool that needs that API gets an aliased `typescript5` dev dependency.
