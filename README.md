# Commons

One memory for every agent on your team.

- Your agents and your teammates share one memory.
- It grows from what agents do, and from GitHub and Notion.
- No account. No server reads it. It works offline.

It runs on Relate in your browser, through WebAssembly.

[Try the sample](https://commons-memory.pages.dev/app/#/p/sample-billing-rewrite) · [Website](https://commons-memory.pages.dev) · [For judges](#for-judges) · [Setup and run](#setup-and-run) · [Limits](#limits)

> Beta. The repo goes public on Dec 11, 2026, for the Relate by Neo4j hackathon.

## Sources

Commons reads these sources. It never writes to them.

| Source | Where it runs | Access |
| --- | --- | --- |
| GitHub | Browser and daemon | Read-only |
| Notion | Daemon only | Read-only |

## Use case

A small team now runs several AI agents per person, often from different vendors. Each agent's memory stays inside that agent. What one person's agent learns in the morning, a teammate's agent learns again in the afternoon. Decisions live in chat logs, so a month later nobody can say why the project changed direction.

Commons gives a project one shared memory that every agent and every teammate reads and writes. The relationships that matter:

- a decision `SUPERSEDES` an earlier one, with the reason, so "why did we switch?" is a chain you can follow;
- a decision is `BASED_ON` facts, and every fact is `SOURCED_FROM` a file, URL, or command output;
- facts are `LEARNED_WHILE` working on a task, and tasks belong to a work item;
- an agent `CLAIMED` a task, so another agent picks something else;
- facts that disagree are linked by `CONTRADICTS` and shown to the team.

## How it uses Relate

- **Mode:** single file.
- **Why this mode:** a project's memory is one Relate store. In Node.js it is a `.rl` file. In the browser, Relate's WebAssembly build keeps its own layout in OPFS. Export downloads a portable `.commons` file of the project's encrypted events, which any Commons device can import, in Node.js or the browser. The daemon can also export the `.rl` file itself.
- **What the graph models:** members, facts, decisions, work items, tasks, claims, handoffs, and their sources.

## For judges

Everything below runs at https://commons-memory.pages.dev with nothing to install, except the commands. Each command runs from a clone with Node.js 22.12 or later, after `npm ci --registry=https://registry.npmjs.org/`.

**Relate and connected context.** Click "Try the sample" on the website. On the sample's brief, ask "Why did we switch to Stripe invoices?". Vector search over facts and decisions finds the decision. One Cypher traversal then follows `SUPERSEDES` back through the decisions it replaced, and `BASED_ON` to the facts and their sources. All of it runs in the page, through Relate's WebAssembly build. Then open the Time tab and drag the slider to Dec 3 to see what the team knew before the switch. The same chain is in the committed store, through Relate's Node.js build:

```sh
node --input-type=module -e 'import { Database } from "@relate/relate"; const db = Database.open("data/billing-rewrite.rl", { readOnly: true }); console.table(db.connect().query("MATCH (new:Decision)-[:SUPERSEDES]->(old:Decision) RETURN new.choice AS decision, old.choice AS replaces").rows)'
```

**Functionality and completeness.** Click "Start a project", name it, and record a decision. In its Settings, under Members and invites, make an invite link and open it in a private window. Keep the first window open on the project, because that window lets the teammate in. Change something on each side and watch it arrive. Check "Pause sync on this device", change both sides, and uncheck it. Both histories merge, and a conflict made while paused is flagged. In Settings, under Export and import, "Export this project" downloads a sealed `.commons` file. "Import a project file" in the private window that joined merges it.

**Usefulness.** The sample is two weeks of a team and its Claude and Codex agents in one memory. It has work items with their requirements, tasks with claims and handoffs, and a decision that replaced another, with the reason. Open its Work tab, then its Decisions tab. On the Agent tab, "Play a recorded example" shows an agent's plan, tool calls, and memory actions, and the built-in assistant does the same live with your own key (see "Setup and run").

**Documentation and reproducibility.** "Setup and run" and "Terminal agents" below give every command, and "Limits" lists what doesn't work yet. To run the whole product locally and its tests:

```sh
npm ci --registry=https://registry.npmjs.org/
npm run check                       # types, lint, and every unit and integration test
npm run assets -w apps/web          # the embedding model, once
npm run dev -w apps/web             # the site on http://127.0.0.1:5173, the app at /app/
npx vitest run packages/core/src/projector.property.test.ts   # merging gives one graph, in every order
```

**Creativity.** One memory for people and for agents from any vendor. It works offline, rewinds to any hour, and keeps its database and search in the page, so no server reads the project. Agents in a terminal join the same project as another device of the same member (`node apps/daemon/dist/cli.js connect`, under "Terminal agents"). `commons run` shows their plan, tool calls, and memory actions live in the terminal.

## Setup and run

- **Try it in the browser:** open the website, once it launches. No install and no sign-up.
- **Run it from a clone,** with Node.js 22 or later:

  ```sh
  npm ci
  npm run assets -w apps/web   # downloads the embedding model once, checked by SHA-256
  npm run dev -w apps/web      # serves the site on http://127.0.0.1:5173, with the app at /app/
  ```

  Without the model, "ask the project" matches keywords instead and says so.

  In the browser, a new project syncs through the hosted relay. Settings > Members and invites makes a one-time invite link that opens the app at https://commons-memory.pages.dev/app/. Export downloads a `.commons` file sealed with the project's key, which any member's device can import to merge. The sample and projects made before sync stay in the browser. They export a plain `.commons.json` that imports as a new project.

### Terminal agents

The `commons` command connects Claude Code, Codex, Kiro, Gemini CLI, and any other ACP or MCP agent to a project. It ships as the npm package `@commons-memory/cli`, which is not published yet. Until then, run it from a clone with Node.js 22.12 or later:

```sh
npm ci --registry=https://registry.npmjs.org/
npx tsc -b
node apps/daemon/dist/cli.js connect --new "Billing rewrite" --goal "Move invoicing to Stripe" --as Ana
node apps/daemon/dist/cli.js run claude     # or run codex, kiro, gemini; `agents` lists the rest
node apps/daemon/dist/cli.js invite         # prints a one-time link for a teammate
```

The teammate runs `commons connect - --as Bo` on their machine and pastes the link, so it stays out of the shell history. If the project uses its own relay, `invite` prints the `--relay` to add.

Once it is published, the same commands are `npx @commons-memory/cli connect …` and `commons run claude`. Any other MCP agent can use a project through `commons mcp --project <id>` over stdio.

- `connect` creates this device's keys, then creates a project (`--new`) or joins one by invite link. Joining waits for an admin's device to let the new device in, so an admin needs a Commons process running for the project, such as `commons sync`.
- Projects sync end-to-end encrypted through a relay: the one `--relay` names at `connect`, else `COMMONS_RELAY`, else the hosted one at `wss://commons-relay.commons-memory.workers.dev`. A project keeps the relay it was created or joined with. The relay holds only ciphertext. Sync runs while a Commons process holds the project: `commons run`, an agent's `commons mcp`, or `commons sync`, which only syncs. A private fact never leaves the device. What an agent writes stays on the device until you share it, with "Share all" at the end of a `commons run` turn or with `commons share`.
- `invite` prints a link that works once, for 7 days (the expiry prints in UTC). It opens the web app at `https://commons-memory.pages.dev/app/` unless `--site` or `COMMONS_WEB_ORIGIN` names another site. Only an admin's device can invite.
- `--site`, `COMMONS_WEB_ORIGIN`, `--relay`, `COMMONS_RELAY`, and the web app's relay setting take an origin only, exactly as typed: a scheme, a host, and an optional port, such as `https://commons.example:8443`, with at most one trailing slash. https:// and wss:// work anywhere; http:// and ws:// only for 127.0.0.1, localhost, or [::1]. Commons refuses a user name, path, query, `#`, percent-escape, or non-ASCII character. It also refuses anything a browser would rewrite, such as `:443`, so the host you read is the host Commons uses. `COMMONS_WEB_ORIGIN` can list several origins, separated by commas. With no other Commons process running for the project, `invite` holds it and waits up to 10 minutes (`--wait`) to let the new member in.
- `rotate` gives the project a new key, sealed to every device in it. `remove <member>` drops a member's devices and rotates without them, so they cannot read what is written after; what they already had stays with them. `remove` asks you to type yes, or takes `--yes` outside a terminal. Both are for admins, and both stop open invite links. A member who joins after a rotation reads what is written from then on. A device removed while offline learns it from the relay refusing it, and `status` then says so.
- `status` shows each project's sync state (live, connecting, waiting for an admin, removed, or not running), when it was last in sync, what waits to send, and the key epoch after a rotation.
- `run` starts the agent through its ACP adapter, already connected to the project's memory. It shows the agent's plan, tool calls, and memory actions in the terminal. The project's template rules answer the agent's permission requests where they apply, and you answer the rest. A rule can reject a request or send it to you, never allow it. New projects get the "Feature work" template, which rejects changes to credential files and commands that touch credentials; `connect --template simple` or `research` picks another.
- `run claude` and `run codex` start a pinned ACP adapter. The first run installs it into `~/.commons/adapters` with `npm ci`. It installs from a lockfile in this repo and the public npm registry, with install scripts off. The Claude adapter includes Anthropic's Claude Agent SDK, which comes under Anthropic's own terms.
- Every other known agent speaks ACP itself, and `run` starts the one you installed, found on PATH: `gemini` (Gemini CLI 0.33.0 or later), `kiro` (Kiro CLI, with its v2 engine, since v3 ignores the project's MCP server), `qwen` (Qwen Code 0.6.1 or later), `opencode`, `goose`, `copilot` (GitHub Copilot CLI), `kimi`, `vibe` (Mistral Vibe), `junie`, `auggie`, and `openhands`. Commons never installs these. When one is missing, `run` says how to install it and how to log in. `commons agents` lists them all and whether each is installed here. `COMMONS_ACP_<AGENT>`, such as `COMMONS_ACP_KIRO`, replaces an agent's command, and `--adapter` does the same for one run.
- Run `commons run` again in another terminal to put another agent on the same project, of the same vendor or another: the second one reaches the project through the first, and gets a name of its own (a second Kiro is `kiro-2`), so each session's writes, brief, and card stay apart.
- `run` also prints `Live view: ws://127.0.0.1:<port>, pairing code <code>`. Paste that line into the Agent tab in the web app to watch the session there, with its plan, prompts, tool calls, memory actions, and questions, and to answer them. Each code works once, and after you pair the terminal prints a new line for the next tab, along with the site that paired. The page connects only to 127.0.0.1. `commons run` accepts pages from the hosted site, or from the sites `COMMONS_WEB_ORIGIN` names instead, and from pages on 127.0.0.1. A browser may ask before a page reaches your computer, or refuse; the page says when it couldn't connect.
- During a turn, Ctrl-C stops the turn. Press it again, or type `/exit` at the prompt, to end the session.

#### `commons connect notion`

`commons connect notion <page or database url>` imports a Notion page or database, and the pages, databases, and rows under it, into the project's memory once. Pages come in with their title and the text of their first blocks, up to 4,000 characters. Database rows come in with their title, status, select, multi-select, and date properties. People properties come in by name only, never by email, and stay empty when the connection has no user information, as the setup below recommends. Each item is an event like any other, so teammates and their agents see it through sync without a token, and agents find it with `recall` and cite it as `notion:<id>`.

- Commons only reads Notion, and only what you shared with your connection. At https://www.notion.so/profile/integrations, create an Internal connection with only **Read content** checked and **No user information**, then add the page under the connection's **Content access**, or from the page's **...** menu under **Connections**. Without a token, the command prints these steps and exits 1.
- Pass the Internal Integration Secret (it starts with `ntn_`) on stdin with `--token-stdin`, so it stays out of the shell history, or in `NOTION_TOKEN`. It goes only to `https://api.notion.com`, and is never written to disk, synced, or printed. `~/.commons/projects/<id>.sources.json` keeps the connected pages and how far each import read, without the token.
- Text that looks like a secret, such as an API key, is replaced with `[removed: looks like a secret]` before the event exists.
- A re-run reads only what changed and writes only new versions, so it costs no events when nothing changed. One import writes at most 2,000 items and makes at most 20,000 requests, and stops once the project holds 80,000 events. It waits when Notion rate-limits it, and Ctrl-C cancels. An import that stops early keeps what it read, says why, and exits 1.
- When another Commons process holds the project, such as an agent's `commons mcp`, the import writes through it. The token and the calls to Notion stay in the `connect` process.
- `commons run` refreshes the connected pages every 10 minutes while it holds the project and `NOTION_TOKEN` is set in its environment, with one line per refresh. It runs while the agent works, and takes `NOTION_TOKEN` out of the environment before it starts the agent, so the agent and its tools never see it.
- `--project <id>` picks the project when the device has more than one.

#### `commons connect github`

`commons connect github <owner/repo>` imports a repo's issues, pull requests with their reviews, milestones, docs (`README.md`, `docs/`, ADRs), and Projects boards into the project's memory once, with the same connector as the web app's Settings, Sources. `--project-board <url>` adds a board the repo doesn't list, and may be given more than once.

- A public repo needs no token. A private repo or a board needs a fine-grained token with read-only access to Metadata, Issues, Pull requests, Contents, and Projects, from `--token-stdin` or `GITHUB_TOKEN`. A classic token is refused. The token goes only to `https://api.github.com`, and is never written to disk, synced, or printed.
- The budgets, the secret scrub, the cursor in `~/.commons/projects/<id>.sources.json`, the exit codes, and the import through another Commons process work as for Notion.
- `commons run` refreshes a connected repo every 10 minutes: a public one always, and one connected with a token while `GITHUB_TOKEN` is set. `commons run` leaves `GITHUB_TOKEN` in the agent's environment, because people set it for their own tools, such as `gh`.

The core product needs no API key. The optional built-in assistant in the web app uses your own key from Anthropic, OpenAI, or DeepSeek, or a model on your computer through Ollama, which needs no key. By default it calls:

- Anthropic's Messages API with `claude-sonnet-5-5` (Claude Sonnet 5.5);
- OpenAI's Responses API with `gpt-6.2-astra` (GPT-6.2 Astra);
- DeepSeek's Chat Completions API at `https://api.deepseek.com` with `deepseek-flash` (DeepSeek V4.1 Flash). DeepSeek's [privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html) says it stores personal data in the People's Republic of China;
- Ollama's OpenAI-compatible API at `http://127.0.0.1:11434` with `mimo-v2.6:9b` (MiMo V2.6 Distill Qwen 9B).

Enter the key in the app under Settings > Assistant, where you can also pick another model. One key works for every project in that browser. It is stored there encrypted. It goes only to the provider you pick, with your request and the project data the assistant reads. With a local Ollama model, nothing leaves your computer. A cloud model in Ollama sends the same data to Ollama's cloud under its terms.

Ollama answers a website only when the site is in `OLLAMA_ORIGINS`. The assistant also needs more context than the 4,000 tokens Ollama gives most laptops (Ollama recommends at least 64,000 for agents). Quit the Ollama app, then run `OLLAMA_ORIGINS=https://commons-memory.pages.dev OLLAMA_CONTEXT_LENGTH=64000 ollama serve`. To keep using the Mac app, run `launchctl setenv OLLAMA_ORIGINS https://commons-memory.pages.dev` and `launchctl setenv OLLAMA_CONTEXT_LENGTH 64000`, then restart the app, and run them again after the Mac restarts. On Windows, or with Ollama as a Linux service, set the same two variables as [Ollama's FAQ](https://docs.ollama.com/faq) shows. Settings lists the models Ollama has. It shows which can call tools (the assistant needs one that can), and which run on Ollama's cloud. Your browser may ask whether the site may reach your computer.

The assistant can't use other OpenAI-compatible servers. The site's security policy names each address the assistant may reach, so an address you type in couldn't be allowed.

## Limits

- **Beta.** Commons hasn't had an external security audit yet.
- **One browser holds a project's recent history.** The web app keeps up to 100,000 events per project in this browser, in OPFS. A browser that refuses persistent storage may clear it under storage pressure, and the status bar says so; export keeps a copy.
- **The sample doesn't sync.** It, and projects made before sync, stay in the browser they were made in. Invites, sync, and offline merging work on a project you create.
- **The browser can't open a `.rl` file.** Relate's WebAssembly build keeps its own layout in OPFS, so the browser moves projects as `.commons` files. `data/billing-rewrite.rl` opens with Relate's Node.js build.
- **Terminal agents need a clone for now.** `@commons-memory/cli` isn't on npm yet. The web app's Agent tab shows a recorded example, or the built-in assistant with your own Anthropic, OpenAI, or DeepSeek key, or Ollama on your computer.
- **Sync needs a relay.** The hosted relay holds only ciphertext, keeps idle projects for 30 days, and has the abuse limits in `apps/relay-worker/DEPLOY.md`.

## Where the data lives

The sample project "Billing rewrite" is two weeks of a team's history in [data/sample-events.json](data/sample-events.json). [data/billing-rewrite.rl](data/billing-rewrite.rl) is the same project as a single-file Relate store, built from those events with Relate's Node.js build (`npm run sample -w apps/web`). The web app creates the sample from the same events file on first visit, and keeps every project in this browser's OPFS.

On your machine, the `commons` command keeps everything in `~/.commons`. The folders are mode 0700 and the files 0600. `COMMONS_HOME` moves the folder.

- `keys.json` holds this device's keys, its name, and the project keys it holds. The member id is derived from the device's signing key.
- `projects/<id>.rl` is a project's store.
- `projects/<id>.json` holds the project's name, goal, creator, template, and relay.
- `projects/<id>.sources.json` holds the Notion pages and GitHub repos connected on this device and each one's cursor, never a token.
- `projects/<id>/sync/` holds what sync keeps: the sealed envelopes, the outbox, tombstones of retracted events, the verified manifest chain, the invite ledger, and `status.json`.
- `live.json` holds the token for the local live view.
- `run/` holds the socket other local Commons processes use to reach a project that is already open.

## What Commons uses

- **Relate capabilities:** single-file stores, the WebAssembly build in the browser, the Node.js build, Cypher queries, vector search combined with traversals, and transactions for concurrent writes.
- **Third-party tools:** listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **AI use:** Commons is built with AI coding agents, which a person directs and reviews. A full statement ships with the launch.

## Prior work

Commons is a new project, started on Dec 4, 2026. It reuses no earlier code.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
