<img src="assets/logo.svg" alt="Commons logo: two overlapping rings, ink and clay" width="72">

# Commons on Relate

**Context your agents can trust.**

Your agents remember. Commons checks it's still true.

Every other tool helps agents remember. Commons tells them when what they remember stopped being true.

| Commons is | Commons is not |
| --- | --- |
| Context integrity: every fact has a source, every decision has evidence. | Another memory or retrieval layer. |
| A Relate graph that says why, and whether it still holds. | A vector dump that returns similar text. |
| Yours. No account. The relay sees only ciphertext. | A hosted service that reads your project. |

![tests](https://img.shields.io/badge/tests-1473%20passing-brightgreen) ![relate](https://img.shields.io/badge/Relate-1.5%20WebAssembly%20and%20single%20file-blue) ![license](https://img.shields.io/badge/license-Apache--2.0-lightgrey)

**[Website](https://commons-memory.pages.dev)** · **[Try the sample in your browser, nothing to install](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite)** · **[Full guide](docs/guide.md)**

## The core: a graph on Relate

Commons keeps a project's shared memory as a graph. Its nodes are decisions, facts, tasks, and sources. It runs on Relate, in the browser with WebAssembly and in Node.js from one `.rl` file. These links matter:

- **`SUPERSEDES`.** A decision replaces an earlier one, with the reason. "Why did we switch?" is a chain you can follow.
- **`BASED_ON`.** A decision rests on facts, or on a GitHub issue or Notion page.
- **`SOURCED_FROM` and `SOURCE`.** Every fact names its source. That is a file, a URL, command output, or a source item.
- **`CONTRADICTS`.** Two facts disagree. Contradictions that agents or people record stay open until a person resolves them.
- **`LEARNED_WHILE`.** A fact was learned while working on a task.
- **`CLAIMED_BY`.** A member claims a task, so other agents pick something else.
- **`IN` and `REFERS_TO`.** A Notion row is in its page. A pull request refers to its issue.

## What Commons checks

`check` reads every current decision, one that nothing supersedes. It flags four things:

| Tag | What it flags |
| --- | --- |
| Changed | A source it rests on was retracted, edited, or reopened after the decision. Closing an item is not a change. |
| Contradicted | A fact recorded after the decision contradicts a fact it rests on. |
| No evidence | The decision has no `BASED_ON` link. |
| Agent-only | Every fact it rests on names only an agent as its source. |

Commons checks provenance and consistency, not truth.

Agents call `check` over MCP before they act. A person clears a flag with a new decision, or reaffirms the decision with a reason. In the sample, `check` reads 2 current decisions in 0.84 ms and flags 1.

<!-- check after #82 merges -->
The Brief's "To check" card shows the same flags.

![What Commons is. The top line reads "Context your agents can trust." Claude Code, Codex, and Kiro each start with an empty memory. Commons appears as one memory under all three, learned from a GitHub issue and a Notion page. A fact that Ana's Claude Code writes shows up in Bob's Codex and Chen's Kiro. Asked "Why did we switch to Stripe invoices?", it answers with the decision and its three sources, from one graph query on Relate in 0.1 ms. The end card reads: Commons, context your agents can trust, commons-memory.pages.dev](assets/intro.gif)

## How memory is stored, retrieved, and queried

- **Stored.** Every write is an event that its device signs. Commons projects the events into the Relate graph.
- **Retrieved.** `recall` finds facts, decisions, and items with a Cypher text match. The web app adds vector search. A traversal then follows the links.
- **Queried.** `why` returns a decision's chain and its sources. `check` says whether the chain still holds. Each is one graph query.

## Built end to end

| Layer | What it is |
| --- | --- |
| Graph core | Decisions, facts, tasks, and sources in one Relate graph, built from signed events. |
| Validation | `check`: four rules over the graph, for agents and on the Brief. |
| Workspace | The web app: the Brief with To check, Board, Updates, Decisions, Time, and Settings with shared setup. |
| CLI | `commons`, which starts 13 ACP agents with the memory connected. On npm soon. |
| MCP | 14 tools for any MCP agent, such as `recall`, `why`, and `check`, plus shared skills as prompts. |
| Sources | GitHub and Notion, read in. Updates go back after a person approves them. |
| Sync | End-to-end encrypted through a relay, with no account. |

## Use case

A small team runs several AI agents per person, from different vendors.
The agents remember what they learned.
Then a GitHub issue changes, and the memory doesn't.
A teammate's agent builds on a decision whose reason is gone.

Commons checks the project's shared memory before an agent acts.

Results, measured on the committed sample store, [`data/billing-rewrite.rl`](data/billing-rewrite.rl):

| What | Measured |
| --- | ---: |
| Events in the sample (four days of a team of 3 and its agents) | 56 |
| Decisions, facts, tasks, work items | 4, 11, 7, 1 |
| Source items: GitHub, Notion | 9, 4 |
| The 3-hop "why" traversal on the 56-event sample, Relate 1.5.0 Node.js build | 0.10 ms, median of 200 runs |
| `check` of the sample's 2 current decisions, which flags 1, Relate 1.5.0 Node.js build | 0.84 ms, median of 200 runs |
| `SUPERSEDES` chain, 50 hops, with each decision's facts, on 100,000 events, Node.js | 0.83 ms (1.6 ms) |
| Tests in `npm run check` | 1473 passing |

The sample times are the median of 200 runs after 20 warm-up runs, on an Apple M4 Pro laptop. [How to measure them](docs/guide.md#measure-the-why-traversal). The `check` time is the whole `check` call from `@commons/core/tools`: its Cypher queries and building the flags. The 100,000-event time is the median of 20 runs, with the first run in brackets, from [packages/bench/RESULTS.md](packages/bench/RESULTS.md).

## How it uses Relate

![Agents and sources feed the commons CLI and the web workspace. Both use core, which writes signed events into the Relate graph and sends encrypted envelopes through the relay to teammates' devices.](docs/architecture/01-overview.svg)

[Architecture](docs/architecture.md) has 12 diagrams: this overview, each layer, and the main workflows.

![The question "Why did we switch to Stripe invoices?" and its answer: the decision "Use Stripe invoices" replaced "Render PDFs ourselves", which replaced "Email HTML invoices", and it rests on GitHub issue #9 and two facts. One graph query on Relate, 0.1 ms.](assets/why.gif)

The "why" query on the sample graph: the decision chain, and what each decision is based on.

- **Mode:** single file. Each project's memory is one Relate store. Picture: [The real graph inside data/billing-rewrite.rl](assets/sample-graph.png).
- **Why this mode:**
  - In Node.js the store is one `.rl` file, which the sample commits to git.
  - The browser runs the same graph through Relate's WebAssembly build, kept in OPFS.
  - No server holds a database. See [Tamper evidence](#tamper-evidence) for what the relay holds.
- **What the graph models:**

```text
(:Decision)-[:SUPERSEDES]->(:Decision)-[:BASED_ON]->(:Fact|:SourceItem)
(:Fact)-[:SOURCED_FROM]->(:Source)        (:Fact)-[:SOURCE]->(:SourceItem)
(:Fact)-[:LEARNED_WHILE]->(:Task)-[:CLAIMED_BY]->(:Member)
(:Fact)-[:CONTRADICTS]->(:Fact)           (:SourceItem)-[:IN|REFERS_TO]->(:SourceItem)
```

"Why did we switch to Stripe invoices?" is one traversal. On the 56-event sample, Relate answers it in about 0.1 ms (median of 200 runs). It returns all 3 hops, including the first decision, which rests on no evidence:

```cypher
MATCH p=(d:Decision {choice:$choice})-[:SUPERSEDES*0..]->(old:Decision)
OPTIONAL MATCH (old)-[:BASED_ON]->(why)
RETURN length(p) AS hop, old.choice, coalesce(why.title, why.text) AS why, why.externalId AS ref
ORDER BY hop
```

Agents ask why with one MCP call, `why`, which runs Cypher on Relate. It takes a decision's ID or words from its choice, and returns the chain hop by hop, with each hop's reason, facts, and their sources. Given an imported item such as `github:owner/repo#9`, it returns the decisions, facts, and items that rest on it. `check` is the call before acting: one Cypher query reads every current decision with what it rests on. It flags a decision when its evidence was retracted, or after the decision had its content edited or was reopened, when a later fact is recorded as contradicting a fact it rests on, when it rests on no evidence, or when it rests only on agents' word. Closing or finishing an item is not a change, because that is often what the decision led to: the content compared is a hash of the title, text, and fields, without state and status. It checks provenance and consistency in the memory, not whether a decision is true. In the sample, GitHub issue #9 closed on Dec 9 after the Stripe decision, which flags nothing. On Dec 10 finance edits it to say the PDF must show the VAT number, so `check` flags the Stripe decision as changed and shows the issue's text then and now. `recall` finds its facts, decisions, and items with a Cypher text match on Relate, and `as_of` is a condition in that query. The daemon has no embeddings, so `recall` doesn't use the vector index. Vector search runs in the web app.

### Tamper evidence

- Every write names the member and the agent that made it.
- Every shared write travels in an envelope that its device signs.
- An event's ID is the SHA-256 hash of its content.
- The relay stores only ciphertext. It sees project, member, device, and event IDs, device and invite keys, IP addresses, event sizes, and arrival times.

## Setup and run

You need Node.js 22.12 or later.

After the first publish of `@commons-memory/cli` to npm, install the command with:

```sh
npm i -g @commons-memory/cli     # or run it once with: npx @commons-memory/cli agents
commons connect --new "Billing rewrite" --as Ana
```

Until then, run it from a clone:

```sh
git clone https://github.com/XuechunHHH/commons && cd commons
npm ci --registry=https://registry.npmjs.org/ && npx tsc -b
alias commons="node $PWD/apps/daemon/dist/cli.js"
commons connect --new "Billing rewrite" --as Ana
```

It prints the new project and what to run next:

```text
This device writes as Ana (member <member id>).
Created project "Billing rewrite" (<project id>) from the "Feature work" template.
It syncs through wss://commons-relay.commons-memory.workers.dev while a Commons process for it runs.
Invite a teammate with: commons invite --project=<project id>
Next: commons run claude   (commons agents lists the others)
Other MCP agents: commons mcp --project=<project id>
```

Next steps:

```sh
commons run kiro                                # an agent with the project's memory; or claude, codex, gemini
commons connect github owner/repo               # import a repo's issues, pull requests, and docs
commons connect notion <page or database url>   # import a Notion page and what is under it
commons mcp                                     # the memory for any other MCP agent, over stdio
```

You can also try it without installing anything:

- **The website:** [commons-memory.pages.dev](https://commons-memory.pages.dev) has the sample.
- **The browser assistant:** the app's Agent tab, with your own Anthropic, OpenAI, or DeepSeek key, or Ollama on your computer.

More setup options are in the [guide](docs/guide.md#setup-variants).

## Sources

Agents propose updates to GitHub and Notion. A person approves each one.

| Source | Where it runs | Access |
| --- | --- | --- |
| GitHub | Browser and daemon | Read, and approved updates |
| Notion | Daemon only | Read, and approved updates |
| Local folders | Daemon | Read-only |

How each connector works: [GitHub](docs/guide.md#commons-connect-github), [Notion](docs/guide.md#commons-connect-notion), and [local folders](docs/guide.md#commons-connect-folder).

### Updates

A proposal can close or reopen an issue, set a Notion row's Status to an option it already has, and add one comment. It never closes or merges a pull request, and never changes a title or a body. When a task linked to an issue is done, Commons proposes closing the issue.

- `commons updates` lists the open proposals with the exact change. `commons updates approve <id>` shows it again and asks you to type yes. `commons updates dismiss <id>` dismisses it.
- `commons run` and `commons connect` send approved updates while `GITHUB_WRITE_TOKEN` or `NOTION_WRITE_TOKEN` is set. `commons updates send --token-stdin` sends them once. `commons run` keeps both tokens out of the agent's environment.
- A write token is separate from the read token. For GitHub, use a fine-grained token with Issues set to read and write. For Notion, make a second connection with Update content and Insert comments.
- A send reads the item first. If the item's state changed since the proposal, the send changes nothing.

### Coming next

None of these work yet. This is how each would connect.

| Source | How it would connect | Runs where |
| --- | --- | --- |
| Google Docs and Drive | Google's API, with a read-only OAuth scope | Browser and daemon |
| Obsidian | Reads the vault's markdown files from disk | Daemon |
| Linear | GraphQL API, with a read-only key | Browser and daemon |
| Jira and Confluence | REST API, with a read-only token | Daemon |
| Slack | The channels you pick, with a read-only bot token | Daemon |
| Asana | REST API, with a read-only token | Daemon |

Each source becomes the same kind of item in the graph, so agents, the board, `why`, and `check` work across all of them.

Next: more sources, then Commons for teams.

## For judges

The first three run on the website, with nothing to install. The last two need a clone. The [guide](docs/guide.md#for-judges-step-by-step) has every step.

| Criterion | Points | Try this |
| --- | ---: | --- |
| Relate and connected context | 30 | [Open the sample](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite) and ask "Why did we switch to Stripe invoices?" |
| Functionality and completeness | 25 | [Start a project](https://commons-memory.pages.dev/app/), invite yourself in a private window, and watch it sync |
| Usefulness | 20 | Open the [sample](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite)'s Brief. "To check" flags a decision whose source changed. |
| Documentation and reproducibility | 15 | Follow [Setup and run](#setup-and-run), then run `npm run check` |
| Creativity | 10 | Pause sync, write on both sides, merge. Property-tested: random event sets, any order, same graph. |

## Terminal agents

The `commons` command connects Claude Code, Codex, Kiro, Gemini CLI, and any other ACP or MCP agent to a project. It ships as the npm package `@commons-memory/cli`. After its first publish, `npm i -g @commons-memory/cli` installs it. Until then, run it from a clone, as in [Setup and run](#setup-and-run).

```sh
commons connect --new "Billing rewrite" --goal "Move invoicing to Stripe" --as Ana
commons run claude     # or run codex, kiro, gemini; `commons agents` lists the rest
commons invite         # prints a one-time link for a teammate
```

The teammate runs `commons connect - --as Bo` and pastes the link, so it stays out of the shell history.

- `connect` creates this device's keys. It then creates a project (`--new`) or joins one by invite link. Joining waits for an admin's device to let the new device in.
- Projects sync end-to-end encrypted through a relay, which holds only ciphertext. A private fact never leaves the device.
- What an agent writes stays on the device until you share it. Use "Share all" at the end of a `commons run` turn, or `commons share`.
- `run` starts the agent through its ACP adapter, already connected to the memory. It shows the agent's plan, tool calls, and memory actions.
- Run `commons run` again in another terminal to add a second agent to the same project. A second Kiro is `kiro-2`.
- `run` prints a live-view line with a pairing code. Paste it into the web app's Agent tab to watch and answer the session there.

Every flag, the relay rules, `invite`, `rotate`, `remove`, `status`, and each agent are in the [guide](docs/guide.md#terminal-agents).

### Shared setup

A team shares skills and MCP servers through the project. Secrets are never shared.

```sh
commons share skill ./SKILL.md
commons share mcp linear --env LINEAR_API_KEY -- npx -y linear-mcp
commons setup                  # lists skills and servers, and what agents proposed
commons setup approve linear   # shows the exact command, then asks you to type yes
```

- A skill is a `SKILL.md` file: front matter with `name` and `description`, then markdown. It is at most 32 KB.
- Every agent gets each skill as the MCP prompt `skill:<name>` and the resource `commons://skills/<name>`. `brief` lists them.
- Skills are instructions your agents follow. Share only skills you trust.
- `share skill` shows the skill and asks you to type yes. It removes anything that looks like a secret.
- A shared server runs on a device only after its person approves it there. A changed config needs approval again.
- `commons run` passes approved servers to the agent and prints one line per server. `commons setup revoke <name>` removes the approval.
- `--env` names a variable the server needs. Each device passes its own value. A command, argument, or URL that looks like a secret is refused.
- An agent can call `propose_skill`. The proposal stays on its device until a person runs `commons share skill <id>`.

## Limits

- **Beta.** Commons hasn't had an external security audit yet.
- **One browser holds a project's recent history.** The web app keeps up to 100,000 events per project, in OPFS. A browser that refuses persistent storage may clear it, and the status bar says so. Export keeps a copy.
- **The sample doesn't sync.** It stays in the browser it was made in. Invites, sync, and offline merging work on a project you create.
- **The browser can't open a `.rl` file.** Relate's WebAssembly build keeps its own layout in OPFS. The browser moves projects as `.commons` files.
- **Terminal agents need a clone until the first publish.** After `@commons-memory/cli` is on npm, `npm i -g @commons-memory/cli` or `npx @commons-memory/cli` runs them with no clone.
- **Approvals trust the machine.** An agent that runs code as you can also approve its own proposals. Keep write tokens off machines where agents run unattended.
- **Sync needs a relay.** The hosted relay holds only ciphertext and keeps idle projects for 30 days. Its abuse limits are in `apps/relay-worker/DEPLOY.md`.

## What Commons uses

- **Relate capabilities:** single-file stores, the WebAssembly build in the browser, the Node.js build, Cypher, vector search, then a graph traversal, and transactions for concurrent writes.
- **Third-party tools:** listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **AI use:** Commons was built with AI coding agents (Claude Code), directed and reviewed by the author. Every change had a written design first and a review by four reviewer agents. The author made every product, security, and licensing decision.

## The video

The presentation video is built from `video/`. [video/presentation.md](video/presentation.md) has the script and what each shot shows. Most of it is recorded, not drawn: `video/record_site.mjs` drives the live site with Playwright, and `video/termcast.mjs` records real terminal runs that `video/term_render.mjs` replays in a window. The animated parts read the committed sample. `video/facts.mjs` and `video/real_graph.mjs` read `data/billing-rewrite.rl` through Relate's Node.js build and time the "why" traversal. The render stops if the narration disagrees with what they found.

The steps need Node.js 22.12 or later, [uv](https://docs.astral.sh/uv/), and ffmpeg, cairo, and pango (macOS: `brew install ffmpeg cairo pango pkgconf`). Run them from the repo root:

```sh
npm ci --registry=https://registry.npmjs.org/ && npx tsc -b
uv run --no-project --with fonttools --with brotli python video/fonts.py            # Newsreader as TTF, from the web app's copy
uv run --no-project --with kokoro-onnx --with soundfile python video/narration.py   # the voice, local Kokoro TTS
node video/record_site.mjs                       # the site takes, in video/media/site
q="Why did we switch to Stripe invoices? Answer in two sentences, and name your source."
node video/termcast.mjs kiro-before-1 /tmp/billing "kiro-cli chat --no-interactive --trust-tools= \"$q\"" -- kiro-cli chat --no-interactive --trust-tools= "$q"
#   and kiro-before-2 and -3 with the other two questions in video/before_after.json, in an empty /tmp/billing
TERM_HOLD_MS=400 node video/term_render.mjs before 120 kiro-before-1 kiro-before-2 kiro-before-3
node video/test_count.mjs                        # runs the tests and counts them, for the evidence beat
uv run --with manim --with networkx manim -qh --media_dir video/media video/presentation.py Story Product Scorecard RealGraph HowItWorks Future EndCard
uv run --no-project --with pillow python video/assemble.py              # the presentation video in ~/Downloads/commons-video/, and video/presentation.srt
uv run --no-project --with faster-whisper python video/transcript_check.py   # the audio says what the captions say
```

`presentation.py` runs `facts.mjs` and `real_graph.mjs` with the `node` on PATH, or with `$NODE`. The recordings, renders, voice clips, and generated JSON are not committed.

## Prior work

Commons is a new project, started on Dec 4, 2026. It reuses no earlier code.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

[Full guide](docs/guide.md) · [Website](https://commons-memory.pages.dev) · Apache-2.0 license
