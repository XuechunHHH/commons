<img src="assets/logo.svg" alt="Commons logo: two overlapping rings, ink and clay" width="72">

# Commons on Relate

**Context your agents can trust.**

Your agents remember. Commons checks it's still true.

[![CI](https://github.com/XuechunHHH/commons/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/XuechunHHH/commons/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@commons-memory/cli?label=npm%20%40commons-memory%2Fcli)](https://www.npmjs.com/package/@commons-memory/cli) [![release](https://img.shields.io/github/v/release/XuechunHHH/commons)](https://github.com/XuechunHHH/commons/releases) ![tests](https://img.shields.io/badge/tests-1526%20passing-brightgreen) ![relate](https://img.shields.io/badge/Relate-1.5%20WebAssembly%20and%20single%20file-blue) [![license](https://img.shields.io/badge/license-Apache--2.0-lightgrey)](LICENSE)

**[Website](https://commons-memory.pages.dev)** · **[Playground](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite)** · **[Video](#demo-video)** · **[Full guide](docs/guide.md)**

| Commons is | Commons is not |
| --- | --- |
| Context integrity: every fact has a source, every decision has evidence. | Another memory or retrieval layer. |
| A Relate graph that says why, and whether it still holds. | A vector dump that returns similar text. |
| Yours. No account. The relay sees only ciphertext. | A hosted service that reads your project. |

![What Commons is. The top line reads "Context your agents can trust." Claude Code, Codex, and Kiro each start with an empty memory. Commons appears as one memory under all three, learned from a GitHub issue and a Notion page. A fact that Ana's Claude Code writes shows up in Bob's Codex and Chen's Kiro. Asked "Why did we switch to Stripe invoices?", it answers with the decision and its three sources, from one graph query on Relate in 0.1 ms. The end card reads: Commons, context your agents can trust, commons-memory.pages.dev](assets/intro.gif)

## The problem

A small team runs several AI agents per person, from different vendors. Each agent remembers what it learned.

Then a GitHub issue changes, or two Notion notes disagree, and the memory doesn't notice.

A teammate's agent builds on a decision whose reason is gone.

Every other tool helps agents remember. Commons tells them when what they remember stopped being true. It checks the project's shared memory before an agent acts.

## What Commons checks

`check` reads every current decision, one that nothing supersedes. It flags four things:

| Tag | What it flags | Query |
| --- | --- | --- |
| Changed | A source it rests on was retracted, edited, or reopened after the decision. Closing an item is not a change. | [`check-decisions.cypher`](packages/core/src/queries/check-decisions.cypher), [`check-versions.cypher`](packages/core/src/queries/check-versions.cypher) |
| Contradicted | A fact recorded after the decision contradicts a fact it rests on. | [`check-decisions.cypher`](packages/core/src/queries/check-decisions.cypher) |
| No evidence | The decision has no `BASED_ON` link. | [`check-decisions.cypher`](packages/core/src/queries/check-decisions.cypher) |
| Agent-only | Every fact it rests on names only an agent as its source. | [`check-decisions.cypher`](packages/core/src/queries/check-decisions.cypher) |

- Commons checks provenance and consistency, not truth.
- Agents call `check` over MCP before they act.
- The Brief's "To check" card shows the same flags.
- A person clears a flag with a new decision, or reaffirms the decision with a reason.
- In the sample, `check` reads 2 current decisions in 0.84 ms and flags 1. [The sample's story](docs/guide.md#how-why-check-and-recall-work).

## Demo video

[![Commons in two minutes (1:59): a team's agents, a decision whose source changed, and how Commons flags it. Click to play on the website.](assets/video-poster.jpg)](https://commons-memory.pages.dev/#video)

**[Watch the 1:59 video](https://commons-memory.pages.dev/#video)** on the website, or [on YouTube](https://youtu.be/nR5tNxhiWa4). No login. Captions are on. It tells the team's story, then shows the graph grow from the sample's 56 events, how `check` flags the changed decision, and how to try it yourself.

## Try it in 60 seconds

**The sample:** a team of three is rebuilding the billing system of an invoicing app. Ana works with Claude Code, Bob with Codex, and Chen with Kiro. On Dec 9, Ana's agent decided to send invoices through Stripe, because finance needed PDF invoices. On Dec 10, finance added a rule to that GitHub request: every PDF must show the VAT number.

1. Open [the playground](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite). Nothing to install, no sign-up.
2. Ask "Why did we switch to Stripe invoices?". You get the decision, what it replaced, and the sources behind it.
3. Look at "To check" on the Brief. It flags the Stripe decision, because finance's request changed after it.

To start your own project from a terminal, with Node.js 22.12 or later:

```sh
npx @commons-memory/cli connect --new "Billing rewrite" --as Ana
npx @commons-memory/cli run claude   # or codex, kiro, gemini
```

## How it uses Relate

![The question "Why did we switch to Stripe invoices?" and its answer: the decision "Use Stripe invoices" replaced "Render PDFs ourselves", which replaced "Email HTML invoices", and it rests on GitHub issue #9 and two facts. One graph query on Relate, 0.1 ms.](assets/why.gif)

Commons uses Relate's single-file mode, one store per project. In Node.js that is one `.rl` file, and the sample commits it: `data/billing-rewrite.rl`, [shown as a graph](assets/sample-graph.png). No server holds a database.

| Relate capability | How Commons uses it | Where in the code |
| --- | --- | --- |
| Single-file store | One `.rl` file per project, which the daemon owns | [`apps/daemon/src/open-project.ts`](apps/daemon/src/open-project.ts) |
| WebAssembly build | The same graph runs in the browser, kept in OPFS | [`apps/web/src/worker/worker.ts`](apps/web/src/worker/worker.ts) |
| Node.js build | The daemon, the CLI, and the committed sample store | [`packages/core/src/store.ts`](packages/core/src/store.ts) |
| Cypher | The reads for `why`, `check`, `recall`, the board, and Ask | [`packages/core/src/queries/`](packages/core/src/queries/) |
| Vector index, then a traversal | "Ask the project" in the web app: `db.index.vector.queryNodes` on all-MiniLM-L6-v2 embeddings, then a traversal of the links | [`apps/web/src/worker/ask.ts`](apps/web/src/worker/ask.ts) |
| Transactions | Each signed event becomes graph writes in one transaction. The store runs one at a time, so agents writing at once lose no writes. | [`packages/core/src/projector.ts`](packages/core/src/projector.ts) |

The queries: [`packages/core/src/queries/`](packages/core/src/queries/) (42 `.cypher` files).

The graph has these links:

```text
(:Decision)-[:SUPERSEDES]->(:Decision)-[:BASED_ON]->(:Fact|:SourceItem)
(:Fact)-[:SOURCED_FROM]->(:Source)        (:Fact)-[:SOURCE]->(:SourceItem)
(:Fact)-[:LEARNED_WHILE]->(:Task)-[:CLAIMED_BY]->(:Member)
(:Fact)-[:CONTRADICTS]->(:Fact)           (:SourceItem)-[:IN|REFERS_TO]->(:SourceItem)
```

What each link means is in the [guide](docs/guide.md#the-graph). Three of the 14 MCP tools answer the questions that matter:

| Tool | What it answers | The query |
| --- | --- | --- |
| `why` | Why did we decide this? Or, given `github:owner/repo#9`, what rests on it? | One traversal: `SUPERSEDES` back to the first decision, then `BASED_ON` to its facts and sources. 0.10 ms on the sample. |
| `check` | Does this decision still hold? | One query over every current decision and what it rests on, with the four rules above. 0.84 ms on the sample. |
| `recall` | What do we know about this? | A Cypher text match on facts, decisions, and items. `as_of` is a condition in the query. |

The core of `check`, shortened from [`check.ts`](packages/core/src/tools/check.ts). It runs as is on the sample store, and returns each current decision with its evidence count and any later contradiction:

```cypher
MATCH (d:Decision) WHERE NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(:Decision) }
RETURN d.choice AS decision,
  COUNT { MATCH (d)-[:BASED_ON]->() } AS evidence,
  [(d)-[:BASED_ON]->(f:Fact) | {fact: f.text,
    contradictedBy: [(f)-[:CONTRADICTS]-(o:Fact) WHERE o.at > d.at | o.text]}] AS facts
```

The full query also compares each source item's versions, for Changed. The `why` query, the full `check` rules, and how `recall` works are in the [guide](docs/guide.md#how-why-check-and-recall-work).

## Architecture

![Agents and sources feed the commons CLI and the web workspace. Both use core, which writes signed events into the Relate graph and sends encrypted envelopes through the relay to teammates' devices.](docs/architecture/01-overview.svg)

[Architecture](docs/architecture.md) has 12 diagrams: this overview, each layer, and the main workflows.

| Memory | How |
| --- | --- |
| Stored | Every write is an event that its device signs. Commons projects the events into the Relate graph. |
| Retrieved | `recall` finds facts, decisions, and items with a Cypher text match. The web app adds vector search. A traversal then follows the links. |
| Queried | `why` returns a decision's chain and its sources. `check` says whether the chain still holds. Each is one graph query. |

## Built end to end

| Layer | What it is |
| --- | --- |
| Graph core | Decisions, facts, tasks, and sources in one Relate graph, built from signed events. |
| Validation | `check`: four rules over the graph, for agents and on the Brief. |
| Workspace | The web app, with the Brief and its To check card, Board, Updates, Decisions, Time, and Settings with shared setup. |
| CLI | `commons`, which starts 13 agents over ACP (Agent Client Protocol) with the memory connected. On npm as `@commons-memory/cli`. |
| MCP | 14 tools for any MCP agent, such as `recall`, `why`, and `check`, plus shared skills as prompts. |
| Sources | Any tool your agents read, such as Google Docs, Slack, or Jira: each fact keeps its link. Commons also watches GitHub, Notion, and markdown folders for changes. |
| Shared setup | Skills and MCP servers shared through the project. Commons never shares secrets. |
| Sync | End-to-end encrypted through a relay, with no account. Offline writes merge. Property tests show that random event sets give the same graph in any order. |

Measured on the committed sample store, `data/billing-rewrite.rl` ([shown as a graph](assets/sample-graph.png), [what is in it](data/README.md)):

| What | Measured |
| --- | ---: |
| Events in the sample (four days of a team of 3 and its agents) | 56 |
| Decisions, facts, tasks, work items | 4, 11, 7, 1 |
| Source items: GitHub, Notion | 9, 4 |
| The 3-hop "why" traversal on the 56-event sample, Relate 1.5.0 Node.js build | 0.10 ms, median of 200 runs |
| `check` of the sample's 2 current decisions, which flags 1, Relate 1.5.0 Node.js build | 0.84 ms, median of 200 runs |
| `SUPERSEDES` chain, 50 hops, with each decision's facts, on 100,000 events, Node.js | 0.83 ms (1.6 ms) |
| Tests in `npm run check` | 1526 passing |

Sample times are medians of 200 runs after 20 warm-up runs, on an Apple M4 Pro laptop. The 100,000-event time is the median of 20 runs, first run in parentheses, from [RESULTS.md](packages/bench/RESULTS.md).

The `check` time is the whole call, its Cypher queries and building the flags. [How to measure them](docs/guide.md#measure-the-why-traversal).

## Setup and run

You need Node.js 22.12 or later. Run any command with `npx @commons-memory/cli`, or install it once:

```sh
npm i -g @commons-memory/cli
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

| Command | What it does |
| --- | --- |
| `commons run kiro` | Starts an agent with the project's memory: `claude`, `codex`, `kiro`, `gemini`, and more |
| `commons invite` | Prints a one-time link. The teammate runs `commons connect - --as Bo` and pastes it. |
| `commons connect github owner/repo` | Imports a repo's issues, pull requests, and docs |
| `commons connect notion <url>` | Imports a Notion page and what is under it |
| `commons connect folder <path>` | Imports a local folder's markdown files |
| `commons mcp` | The memory for any other MCP agent, over stdio |
| `commons share skill ./SKILL.md` | Shares a skill with every agent on the project |

The browser assistant needs no install. Open the app's Agent tab, then enter your own key under Settings > Assistant:

| Provider | Default model |
| --- | --- |
| Anthropic | `claude-sonnet-5-5` (Claude Sonnet 5.5) |
| OpenAI | `gpt-6.2-astra` (GPT-6.2 Astra) |
| DeepSeek | `deepseek-flash` (DeepSeek V4.1 Flash) |
| Ollama, on your computer, no key | `mimo-v2.6:9b` (MiMo V2.6 Distill Qwen 9B) |

The core product needs no key. The key stays in the browser and goes only to the provider you pick. More in the guide: [setup variants](docs/guide.md#setup-variants), [terminal agents](docs/guide.md#terminal-agents), [shared setup](docs/guide.md#shared-setup), and [the assistant](docs/guide.md#the-built-in-assistant).

## Sources

Commons works with any tool your agents can read. Commons watches some of them for changes.

| How it gets in | Tools | What `check` can tell |
| --- | --- | --- |
| An agent records a fact, with its link | Any tool the agent reads: Google Docs, Slack, Jira, Linear, a web page, a file | Contradicted, No evidence, and Agent-only |
| A connector imports and watches it | GitHub (browser and daemon), Notion (daemon), local markdown folders such as Google Docs exports or an Obsidian vault (daemon) | All four, including Changed: the source was edited after the decision |

Agents propose updates to GitHub and Notion. A person approves each one in the web app.

The guide covers [what an update can change and the connectors coming next](docs/guide.md#updates), and how the [GitHub](docs/guide.md#commons-connect-github), [Notion](docs/guide.md#commons-connect-notion), and [local folder](docs/guide.md#commons-connect-folder) connectors work.

## For judges

All five run with nothing to clone. The first three run on the website, the last two with `npx`. The [guide](docs/guide.md#for-judges-step-by-step) has every step.

| Criterion | Points | Try this |
| --- | ---: | --- |
| Relate and connected context | 30 | [Open the sample](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite) and ask "Why did we switch to Stripe invoices?" |
| Functionality and completeness | 25 | On the [sample](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite), click "Copy into a real project", then invite yourself from a private window and watch it sync |
| Usefulness | 20 | Open the [sample](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite)'s Brief. "To check" flags a decision whose source changed. |
| Documentation and reproducibility | 15 | Follow [Setup and run](#setup-and-run) with `npx @commons-memory/cli` |
| Creativity | 10 | Run `npx @commons-memory/cli run claude` and `run codex` in two terminals. Both agents share one memory. |

## Limits

- **Beta.** Commons hasn't had an external security audit yet.
- **One browser holds a project's recent history.** The web app keeps up to 100,000 events per project, in OPFS. A browser that refuses persistent storage may clear it and says so in the status bar, so export a copy.
- **The sample stays in your browser.** Copy it into a real project to try invites and sync.
- **The browser can't open a `.rl` file.** Relate's WebAssembly build keeps its own layout in OPFS. The browser moves projects as `.commons` files.
- **Updates are approved in the web app, not the terminal.** An agent with full access to your account can still act as you. Run agents in a sandbox or as another user for strong isolation.
- **The relay is a mailbox, not storage.** Your devices hold the whole project. The relay holds only ciphertext.
- **The hosted relay clears a project after 30 idle days.** The next device to connect fills it again. Open invite links stop working, so make new ones. A member who joins after the cleanup doesn't see the names of members who joined before it.
- **Want other limits? Run your own relay.** Follow [apps/relay-worker/DEPLOY.md](apps/relay-worker/DEPLOY.md), which also lists the hosted relay's abuse limits, then pass `--relay` to `commons connect`.
- **Commons watches GitHub, Notion, and markdown folders for edits.** Facts from other tools keep their link, but an edit there isn't flagged yet. Connectors coming next: Google Docs, Linear, Jira, Slack, Confluence, and Asana.

## What Commons uses

- **Relate capabilities:** single-file stores, the WebAssembly build in the browser, the Node.js build, Cypher, vector search, then a graph traversal, and transactions for concurrent writes.
- **Third-party tools:** listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **AI models in the product:** all-MiniLM-L6-v2 embeds text for "ask the project", in the browser. The optional assistant calls the provider and model you pick, listed in [Setup and run](#setup-and-run).
- **AI-assisted development:** the author built Commons with AI coding agents (Claude Code), and directed and reviewed their work. Every change had a written design first and a review by four reviewer agents. The author made every product, security, and licensing decision.

The video is made from `video/`, mostly recorded from the live site, with a real agent run shown in the web app. [How to build it](docs/guide.md#build-the-presentation-video).

## Prior work

Commons is a new project, started on Dec 4, 2026. It reuses no earlier code.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

[Full guide](docs/guide.md) · [Website](https://commons-memory.pages.dev) · Apache-2.0 license
