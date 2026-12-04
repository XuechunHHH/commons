# Commons

Open a URL, and your agents and your teammates' agents share one memory, live, even offline, with no account and no server reading your data.

> Status: in development. Commons launches as a public beta for the Relate by Neo4j hackathon on Dec 11, 2026, when this repo becomes public.

## Use case

A small team now runs several AI agents per person, often from different vendors, and each agent's memory is locked inside that agent. What one person's agent learns in the morning, a teammate's agent learns again in the afternoon. Decisions live in chat logs, so a month later nobody can say why the project changed direction.

Commons gives a project one shared memory that every agent and every teammate reads and writes. The relationships that matter:

- a decision `SUPERSEDES` an earlier one, with the reason, so "why did we switch?" is a chain you can follow;
- a decision is `BASED_ON` facts, and every fact is `SOURCED_FROM` a file, URL, or command output;
- facts are `LEARNED_WHILE` working on a task, and tasks belong to a work item;
- an agent `CLAIMED` a task, so another agent picks something else;
- facts that disagree are linked by `CONTRADICTS` and shown to the team.

## How it uses Relate

- **Mode:** single file.
- **Why this mode:** a project's memory is one `.rl` file you can export, send to a teammate, and keep as an hourly snapshot. In the browser the file lives in OPFS, through Relate's WebAssembly build.
- **What the graph models:** members, facts, decisions, work items, tasks, claims, handoffs, and their sources.

## Setup and run

Coming with the launch, in two ways:

- **Try it in the browser:** open the website. No install and no sign-up.
- **Run it from a clone:** install steps and one command that starts the same app locally.

The core product needs no API key. The optional built-in assistant uses your own key, and this section will name the provider, the model, and where you enter the key.

## Where the data lives

The sample project's store will be committed at `data/billing-rewrite.rl`.

## What Commons uses

- **Relate capabilities:** single-file stores, the WebAssembly build in the browser, the Node.js build, Cypher queries, vector search combined with traversals, and transactions for concurrent writes.
- **Third-party tools:** listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **AI use:** Commons is built with AI coding agents, which a person directs and reviews. A full statement ships with the launch.

## Prior work

Commons is a new project, started on Dec 4, 2026. It reuses no earlier code.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
