# Commons guide

The [README](../README.md) is the short version. This guide has every step and option.

- [For judges, step by step](#for-judges-step-by-step)
  - [Start here: To check](#start-here-to-check)
- [Setup variants](#setup-variants)
- [Terminal agents](#terminal-agents)
- [`commons connect notion`](#commons-connect-notion)
- [`commons connect github`](#commons-connect-github)
- [The built-in assistant](#the-built-in-assistant)
- [The graph](#the-graph)
- [How `why`, `check`, and `recall` work](#how-why-check-and-recall-work)
- [Tamper evidence](#tamper-evidence)
- [Shared setup](#shared-setup)
- [Updates](#updates)
- [Build the presentation video](#build-the-presentation-video)
- [Measure the why traversal](#measure-the-why-traversal)
- [Rebuild the README animations](#rebuild-the-readme-animations)
- [Where the data lives](#where-the-data-lives)

## For judges, step by step

Everything below runs at https://commons-memory.pages.dev with nothing to install, except the commands. The `commons` commands run with `npx @commons-memory/cli`, with Node.js 22.12 or later. The `node` commands that open `data/billing-rewrite.rl` need a clone and `npm ci --registry=https://registry.npmjs.org/`.

Start with the "To check" card. It shows what Commons is for.

### Start here: To check

The sample has one flag. The decision "Use Stripe invoices, not our own PDFs" is from Dec 9. It rests on GitHub issue #9. On Dec 10, finance edited the issue: the PDF must show the VAT number. So `check` flags the decision as Changed.


1. Click "Try the sample" on the website. The Brief opens.
2. The first card is "To check: 1". Its row reads Changed.
3. Open the row. The why chain marks the weak hop.
4. The card on the right shows what the decision used and what the source says now.
5. Click "Make a new decision". The decide form opens with the change filled in.
6. Record it. The row leaves "To check", and the count drops to 0.
7. "Still holds" is the other way out. It asks for a one-line reason.

Agents get the same flags over MCP. Call `check` with no argument for every current decision, or pass a decision or a task. From a clone, [Measure the why traversal](#measure-the-why-traversal) prints the sample's flag.

`check` has four rules: Changed, Contradicted, No evidence, and Agent-only. Closing an issue is not a change. Commons checks provenance and consistency, not truth.

### Every criterion

| Criterion | Points | Where to look |
| --- | ---: | --- |
| Relate and connected context | 30 | [Relate and connected context](#relate-and-connected-context) |
| Functionality and completeness | 25 | [Functionality and completeness](#functionality-and-completeness) |
| Usefulness | 20 | [Usefulness](#usefulness) |
| Documentation and reproducibility | 15 | [Documentation and reproducibility](#documentation-and-reproducibility) |
| Creativity | 10 | [Creativity](#creativity) |

### Relate and connected context

1. Click "Try the sample" on the website.
2. On the sample's brief, ask "Why did we switch to Stripe invoices?".
3. The answer comes from vector search, then a graph traversal. Vector search over facts and decisions finds the decision.
4. A Cypher traversal follows `SUPERSEDES` back through the decisions it replaced, and `BASED_ON` to the facts and their sources. All of it runs in the page, through Relate's WebAssembly build.
5. Open the Time tab and drag the slider to Dec 8. It shows what the team knew before the switch to Stripe on Dec 9.
6. Agents ask why with one MCP call, `why`, which runs Cypher on Relate. Pass `decision` (an ID or words from its choice) for the chain, or `source` (such as `github:owner/repo#9`) for what rests on an item.

The same chain is in the committed store, through Relate's Node.js build:

```sh
node --input-type=module -e 'import { Database } from "@relate/relate"; const db = Database.open("data/billing-rewrite.rl", { readOnly: true }); console.table(db.connect().query("MATCH (new:Decision)-[:SUPERSEDES]->(old:Decision) RETURN new.choice AS decision, old.choice AS replaces").rows)'
```

### Functionality and completeness

1. On the sample's brief, click "Copy into a real project", then "Make my copy". The copy is a project you own, with the same story and "To check: 1". Every event in it is yours, and each item says who wrote it in the sample, such as "From the sample: Ana Ruiz's Claude".
2. In the copy's Settings, under Members and invites, make an invite link. Open it in a private window to invite yourself.
3. Keep the first window open on the project, because that window lets the teammate in.
4. Change something on each side and watch it arrive.
5. Check "Pause sync on this device", change both sides, and uncheck it. Both histories merge, and a conflict made while paused is flagged.
6. In Settings, under Export and import, "Export this project" downloads a sealed `.commons` file. "Import a project file" in the private window that joined merges it.

### Usefulness

The sample is four days of a team of 3 and its Claude, Codex, and Kiro agents in one memory, from Mon Dec 7 to the launch on Thu Dec 10, 2026. It has a work item with its requirements, tasks with a claim and a handoff, and a decision that replaced another, with the reason.

1. Open its Work tab, then its Decisions tab.
2. On the Agent tab, "Play a recorded example" shows an agent's plan, tool calls, and memory actions.
3. The built-in assistant does the same live with your own key. See [The built-in assistant](#the-built-in-assistant).

### Documentation and reproducibility

The README's [Setup and run](../README.md#setup-and-run) and this guide give every command. The README's [Limits](../README.md#limits) lists what doesn't work yet. To run the whole product locally and its tests:

```sh
npm ci --registry=https://registry.npmjs.org/
npm run check                       # types, lint, and every unit and integration test
npm run assets -w apps/web          # the embedding model, once
npm run dev -w apps/web             # the site on http://127.0.0.1:5173, the app at /app/
npx vitest run packages/core/src/projector.property.test.ts   # property-tested: random event sets, any order, same graph
```

### Creativity

- One memory for people and for agents from any vendor.
- It works offline and rewinds to any hour.
- Its database and search stay in the page. The relay stores only ciphertext. It sees project, member, device, and event IDs, device and invite keys, IP addresses, event sizes, and arrival times.
- Agents in a terminal join the same project as another device of the same member. See [Terminal agents](#terminal-agents).
- `commons run` shows their plan, tool calls, and memory actions live in the terminal.

## Setup variants

**In the browser.** Open the website. There is no install and no sign-up.

**From a clone,** with Node.js 22.12 or later:

```sh
npm ci --registry=https://registry.npmjs.org/
npm run assets -w apps/web   # downloads the embedding model once, checked by SHA-256
npm run dev -w apps/web      # serves the site on http://127.0.0.1:5173, with the app at /app/
```

Without the model, "ask the project" matches keywords instead and says so.

- In the browser, a new project syncs through the hosted relay.
- Settings > Members and invites makes a one-time invite link. It opens the app at https://commons-memory.pages.dev/app/.
- Export downloads a `.commons` file sealed with the project's key. Any member's device can import it to merge.
- The sample and projects made before sync stay in the browser. They export a plain `.commons.json` that imports as a new project.

## Terminal agents

The `commons` command connects Claude Code, Codex, Kiro, Gemini CLI, and any other ACP or MCP agent to a project. It ships as the npm package `@commons-memory/cli`. It needs Node.js 22.12 or later. Install it with:

```sh
npm i -g @commons-memory/cli
commons connect --new "Billing rewrite" --goal "Move invoicing to Stripe" --as Ana
commons run claude     # or run codex, kiro, gemini; `commons agents` lists the rest
commons invite         # prints a one-time link for a teammate
```

`npx @commons-memory/cli <command>` runs it without installing.

**From a clone,** for contributors, after `npm ci` and `npx tsc -b`, `node apps/daemon/dist/cli.js` is the same command:

```sh
node apps/daemon/dist/cli.js connect --new "Billing rewrite" --goal "Move invoicing to Stripe" --as Ana
node apps/daemon/dist/cli.js run claude     # or run codex, kiro, gemini; `agents` lists the rest
node apps/daemon/dist/cli.js invite         # prints a one-time link for a teammate
```

The teammate runs `commons connect - --as Bo` on their machine and pastes the link, so it stays out of the shell history. If the project uses its own relay, `invite` prints the `--relay` to add.

Any other MCP agent can use a project through `commons mcp --project <id>` over stdio.

- `connect` creates this device's keys. It then creates a project (`--new`) or joins one by invite link. Joining waits for an admin's device to let the new device in. So an admin needs a Commons process running for the project, such as `commons sync`.
- Projects sync end-to-end encrypted through a relay. It is the one `--relay` names at `connect`, else `COMMONS_RELAY`, else the hosted one at `wss://commons-relay.commons-memory.workers.dev`. A project keeps the relay it was created or joined with. The relay holds only ciphertext.
- The relay is a mailbox, not storage. Your devices hold the whole project.
- The hosted relay clears a project after 30 idle days. The next device to connect fills it again: it sends the manifests and every event the relay lacks. Two things don't come back. Open invite links stop working, so make new ones. A member's join record, which their invite key signed, stays on the devices that have it, so a member who joins after the cleanup doesn't see the names of members who joined before it.
- Want other limits? Run your own relay: follow [apps/relay-worker/DEPLOY.md](../apps/relay-worker/DEPLOY.md), then pass `--relay` to `commons connect`.
- Sync runs while a Commons process holds the project: `commons run`, an agent's `commons mcp`, or `commons sync`, which only syncs.
- A private fact never leaves the device. What an agent writes stays on the device until you share it, with "Share all" at the end of a `commons run` turn or with `commons share`.
- `invite` prints a link that works once, for 7 days. The expiry prints in UTC. The link opens the web app at `https://commons-memory.pages.dev/app/` unless `--site` or `COMMONS_WEB_ORIGIN` names another site. Only an admin's device can invite.
- `--site`, `COMMONS_WEB_ORIGIN`, `--relay`, `COMMONS_RELAY`, and the web app's relay setting take an origin only, exactly as typed. An origin is a scheme, a host, and an optional port, such as `https://commons.example:8443`, with at most one trailing slash.
  - https:// and wss:// work anywhere. http:// and ws:// work only for 127.0.0.1, localhost, or [::1].
  - Commons refuses a user name, path, query, `#`, percent-escape, or non-ASCII character. It also refuses anything a browser would rewrite, such as `:443`, so the host you read is the host Commons uses.
  - `COMMONS_WEB_ORIGIN` can list several origins, separated by commas.
- With no other Commons process running for the project, `invite` holds it. It waits up to 10 minutes (`--wait`) to let the new member in.
- `rotate` gives the project a new key, sealed to every device in it.
- `remove <member>` drops a member's devices and rotates without them, so they cannot read what is written after. What they already had stays with them. `remove` asks you to type yes, or takes `--yes` outside a terminal.
- Both `rotate` and `remove` are for admins, and both stop open invite links. A member who joins after a rotation reads what is written from then on. A device removed while offline learns it when the relay refuses it, and `status` then says so.
- `status` shows each project's sync state: live, connecting, waiting for an admin, removed, or not running. It also shows when the project was last in sync, what waits to send, and the key epoch after a rotation.
- `run` starts the agent through its ACP adapter, already connected to the project's memory. It shows the agent's plan, tool calls, and memory actions in the terminal.
- The project's template rules answer the agent's permission requests where they apply, and you answer the rest. A rule can reject a request or send it to you, never allow it. New projects get the "Feature work" template. It rejects changes to credential files and commands that touch credentials. `connect --template simple` or `research` picks another.
- `run claude` and `run codex` start a pinned ACP adapter. The first run installs it into `~/.commons/adapters` with `npm ci`, from a lockfile in this repo and the public npm registry, with install scripts off. The Claude adapter includes Anthropic's Claude Agent SDK, which comes under Anthropic's own terms.
- Every other known agent speaks ACP itself, and `run` starts the one you installed, found on PATH:
  - `gemini` (Gemini CLI 0.33.0 or later);
  - `kiro` (Kiro CLI, with its v2 engine, since v3 ignores the project's MCP server);
  - `qwen` (Qwen Code 0.6.1 or later);
  - `opencode`, `goose`, `copilot` (GitHub Copilot CLI), `kimi`, `vibe` (Mistral Vibe), `junie`, `auggie`, and `openhands`.
- Commons never installs these. When one is missing, `run` says how to install it and how to log in. `commons agents` lists them all and whether each is installed here.
- Updates are approved in the web app, not the terminal. An agent with full access to your account can still act as you. Run agents in a sandbox or as another user for strong isolation.
- `COMMONS_ACP_<AGENT>`, such as `COMMONS_ACP_KIRO`, replaces an agent's command, and `--adapter` does the same for one run.
- Run `commons run` again in another terminal to put another agent on the same project, of the same vendor or another. The second one reaches the project through the first. It gets a name of its own (a second Kiro is `kiro-2`), so each session's writes, brief, and card stay apart.
- `run` also prints `Live view: ws://127.0.0.1:<port>, pairing code <code>`. Paste that line into the Agent tab in the web app to watch the session there and answer it. The tab shows its plan, prompts, tool calls, memory actions, and questions.
  - Each code works once. After you pair, the terminal prints a new line for the next tab, along with the site that paired.
  - The page connects only to 127.0.0.1. `commons run` accepts pages from the hosted site, or from the sites `COMMONS_WEB_ORIGIN` names instead, and from pages on 127.0.0.1.
  - A browser may ask before a page reaches your computer, or refuse. The page says when it couldn't connect.
- During a turn, Ctrl-C stops the turn. Press it again, or type `/exit` at the prompt, to end the session.

## `commons connect notion`

`commons connect notion <page or database url>` imports a Notion page or database once, with the pages, databases, and rows under it.

- Pages come in with their title and the text of their first blocks, up to 4,000 characters.
- Database rows come in with their title, status, select, multi-select, and date properties.
- People properties come in by name only, never by email. They stay empty when the connection has no user information, as the setup below recommends.
- Each item is an event like any other. Teammates and their agents see it through sync without a token. Agents find it with `recall` and cite it as `notion:<id>`.

How it handles access and limits:

- Commons only reads Notion, and only what you shared with your connection. At https://www.notion.so/profile/integrations, create an Internal connection with only **Read content** checked and **No user information**. Then add the page under the connection's **Content access**, or from the page's **...** menu under **Connections**. Without a token, the command prints these steps and exits 1.
- Pass the Internal Integration Secret (it starts with `ntn_`) on stdin with `--token-stdin`, so it stays out of the shell history, or in `NOTION_TOKEN`. It goes only to `https://api.notion.com`, and is never written to disk, synced, or printed.
- `~/.commons/projects/<id>.sources.json` keeps the connected pages and how far each import read, without the token.
- Text that looks like a secret, such as an API key, becomes `[removed: looks like a secret]` before the event exists.
- A re-run reads only what changed and writes only new versions. It costs no events when nothing changed.
- One import writes at most 2,000 items and makes at most 20,000 requests. It stops once the project holds 80,000 events. It waits when Notion rate-limits it, and Ctrl-C cancels. An import that stops early keeps what it read, says why, and exits 1.
- When another Commons process holds the project, such as an agent's `commons mcp`, the import writes through it. The token and the calls to Notion stay in the `connect` process.
- `commons run` refreshes the connected pages every 10 minutes while it holds the project and `NOTION_TOKEN` is set, with one line per refresh. It takes `NOTION_TOKEN` out of the environment before it starts the agent, so the agent and its tools never see it.
- `--project <id>` picks the project when the device has more than one.

## `commons connect github`

`commons connect github <owner/repo>` imports a repo once into the project's memory: issues, pull requests with their reviews, milestones, docs (`README.md`, `docs/`, ADRs), and Projects boards. It uses the same connector as the web app's Settings, Sources. `--project-board <url>` adds a board the repo doesn't list, and may be given more than once.

- A public repo needs no token.
- A private repo or a board needs a fine-grained token with read-only access to Metadata, Issues, Pull requests, Contents, and Projects. Pass it with `--token-stdin` or `GITHUB_TOKEN`. A classic token is refused. The token goes only to `https://api.github.com`, and is never written to disk, synced, or printed.
- The budgets, the secret scrub, the cursor in `~/.commons/projects/<id>.sources.json`, the exit codes, and the import through another Commons process work as for Notion.
- `commons run` refreshes a connected repo every 10 minutes. A public one always refreshes, and one connected with a token refreshes while `GITHUB_TOKEN` is set.
- `commons run` leaves `GITHUB_TOKEN` in the agent's environment, because people set it for their own tools, such as `gh`.

## `commons connect folder`

`commons connect folder <path>` imports a local folder's markdown files into the project's memory, such as `docs/`, `adr/`, `decisions/`, a notes folder, or an Obsidian vault. Teammates and their agents see them through sync.

- It reads only `*.md` and `*.markdown` files, at most 200 of 256 KB each, the first by path. It skips dot-folders such as `.git` and `.obsidian`, and `node_modules`.
- It only reads the folder and never writes to it. It never follows a symlink out of the folder or to a folder, and reads a symlinked file only at a path it would read anyway, so `notes.md -> .env` is not read. A file with a second hard link is not read. Your home folder, or one above it, is refused.
- Each file becomes a doc item. Its title is the first `#` heading, or else the file name. Its text, up to 4,000 characters, is the excerpt, and its modified time is the item's time. Relative links to other files in the folder become links between the items.
- Items go by the folder's name, or by `--name <label>`, and never by its path. A file whose path looks like a secret is left out. Agents cite a file as `folder:<label>/<path>`, such as `folder:docs/adr/0003.md`. A space in a path is written `%20`.
- The command prints the label and the file count. The first time, it asks you to type yes, because the files' text goes to every teammate. `--yes` answers ahead, for scripts. Outside a terminal, without `--yes`, it exits 2.
- `~/.commons/projects/<id>.sources.json` keeps the folder's path, on this device only. `commons run` refreshes the folder every 10 minutes.
- A re-run writes only the files whose modified time moved. Text that looks like a secret is removed, as for Notion.
- Limits: a deleted file stays in the memory with its last version, and a renamed file becomes a new item. The web app can't read local folders, so folders connect only from the `commons` command. Every teammate needs a version of Commons that knows folder items before anyone connects a folder.

## The built-in assistant

The core product needs no API key. The optional built-in assistant in the web app uses your own key from Anthropic, OpenAI, or DeepSeek. It can also use a model on your computer through Ollama, which needs no key. By default it calls:

- Anthropic's Messages API with `claude-sonnet-5-5` (Claude Sonnet 5.5);
- OpenAI's Responses API with `gpt-6.2-astra` (GPT-6.2 Astra);
- DeepSeek's Chat Completions API at `https://api.deepseek.com` with `deepseek-flash` (DeepSeek V4.1 Flash). DeepSeek's [privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html) says it stores personal data in the People's Republic of China;
- Ollama's OpenAI-compatible API at `http://127.0.0.1:11434` with `mimo-v2.6:9b` (MiMo V2.6 Distill Qwen 9B).

Enter the key in the app under Settings > Assistant, where you can also pick another model.

- One key works for every project in that browser. It is stored there encrypted.
- It goes only to the provider you pick, with your request and the project data the assistant reads.
- With a local Ollama model, nothing leaves your computer. A cloud model in Ollama sends the same data to Ollama's cloud under its terms.

Ollama answers a website only when the site is in `OLLAMA_ORIGINS`. The assistant also needs more context than the 4,000 tokens Ollama gives most laptops. Ollama recommends at least 64,000 for agents.

- Quit the Ollama app, then run `OLLAMA_ORIGINS=https://commons-memory.pages.dev OLLAMA_CONTEXT_LENGTH=64000 ollama serve`.
- To keep using the Mac app, run `launchctl setenv OLLAMA_ORIGINS https://commons-memory.pages.dev` and `launchctl setenv OLLAMA_CONTEXT_LENGTH 64000`. Then restart the app. Run them again after the Mac restarts.
- On Windows, or with Ollama as a Linux service, set the same two variables as [Ollama's FAQ](https://docs.ollama.com/faq) shows.

Settings lists the models Ollama has. It shows which can call tools (the assistant needs one that can), and which run on Ollama's cloud. Your browser may ask whether the site may reach your computer.

The assistant can't use other OpenAI-compatible servers. The site's security policy names each address the assistant may reach, so it can't allow an address you type in.

### Test the assistant against a real provider

The assistant's other tests use a fake provider. `apps/web/e2e/assistant-real.spec.ts` drives the production build in a clean Chromium with a real one. It saves the provider and key in Settings, asks "Why did we switch to Stripe invoices? Then run check." on the Agent tab, and expects a `why` call, a `check` card, and an answer that names Stripe and the changed GitHub issue. It is skipped unless `ASSISTANT_REAL_PROVIDER` and `ASSISTANT_REAL_KEY` are set. Never set them in CI. A run costs a few cents.

On macOS, keep the key in the Keychain and run the spec with it:

```sh
security add-generic-password -U -a "$USER" -s commons-anthropic-test -w   # asks for the key
sh scripts/assistant-real.sh anthropic
```

The script takes `anthropic`, `openai`, `deepseek`, or `ollama`, and reads the key from the item `commons-<provider>-test`. It puts the key only in the environment of the Playwright command and never prints it. Ollama needs no key, but it must be running with `OLLAMA_ORIGINS` set to the site's address.

- `ASSISTANT_REAL_SITE=https://commons-memory.pages.dev` runs against the live site instead of a local build.
- `ASSISTANT_REAL_MODEL` picks a model other than the default.
- `ASSISTANT_REAL_FAKE=1` runs the same steps against a fake provider, to check the spec without a key.

The spec turns off traces, screenshots, and videos, because they would record the key, and it checks that the key field is a password field. On failure it writes `assistant-real-report.json` under `apps/web/test-results/` with the error text the page showed and each failed request's URL, status, and the provider's error message, with the key masked.

## The graph

Each project's memory is one Relate graph. Its nodes are decisions, facts, tasks, and sources. These links matter:

- **`SUPERSEDES`.** A decision replaces an earlier one, with the reason. "Why did we switch?" is a chain you can follow.
- **`BASED_ON`.** A decision rests on facts, or on a GitHub issue or Notion page.
- **`SOURCED_FROM` and `SOURCE`.** Every fact names its source. That is a file, a URL, command output, or a source item.
- **`CONTRADICTS`.** Two facts disagree. Contradictions that agents or people record stay open until a person resolves them.
- **`LEARNED_WHILE`.** An agent or a person learned the fact while working on a task.
- **`CLAIMED_BY`.** A member claims a task, so other agents pick something else.
- **`IN` and `REFERS_TO`.** A Notion row is in its page. A pull request refers to its issue.

Single-file mode means:

- In Node.js the store is one `.rl` file, which the sample commits to git.
- The browser runs the same graph through Relate's WebAssembly build, kept in OPFS.
- No server holds a database. See [Tamper evidence](#tamper-evidence) for what the relay holds.

## How `why`, `check`, and `recall` work

Agents reach the graph through MCP tools that run Cypher on Relate.

### `why`

- It takes a decision's ID or words from its choice.
- It returns the chain hop by hop, with each hop's reason, facts, and their sources.
- Given an imported item such as `github:owner/repo#9`, it returns the decisions, facts, and items that rest on it.

"Why did we switch to Stripe invoices?" is one traversal. On the 56-event sample, Relate answers it in about 0.1 ms (median of 200 runs). It returns all 3 hops, including the first decision, which rests on no evidence:

```cypher
MATCH p=(d:Decision {choice:$choice})-[:SUPERSEDES*0..]->(old:Decision)
OPTIONAL MATCH (old)-[:BASED_ON]->(why)
RETURN length(p) AS hop, old.choice, coalesce(why.title, why.text) AS why, why.externalId AS ref
ORDER BY hop
```

### `check`

`check` is the call before acting. One Cypher query reads every current decision with what it rests on. It flags a decision when:

- its evidence was retracted, edited, or reopened after the decision;
- someone records a later fact that contradicts a fact it rests on;
- it rests on no evidence;
- it rests only on agents' word.

Closing or finishing an item is not a change, because that is often what the decision led to. The content compared is a hash of the title, text, and fields, without state and status. `check` checks provenance and consistency in the memory, not whether a decision is true.

In the sample:

1. GitHub issue #9 closed on Dec 9, after the Stripe decision. That flags nothing.
2. On Dec 10 finance edits it to say the PDF must show the VAT number.
3. `check` flags the Stripe decision as changed, and shows the issue's text then and now.

### `recall`

- `recall` finds facts, decisions, and items with a Cypher text match on Relate.
- `as_of` is a condition in that query.
- The daemon has no embeddings, so `recall` doesn't use the vector index. Vector search runs in the web app.

## Tamper evidence

- Every write names the member and the agent that made it.
- Every shared write travels in an envelope that its device signs.
- An event's ID is the SHA-256 hash of its content.
- The relay stores only ciphertext. It sees project, member, device, and event IDs, device and invite keys, IP addresses, event sizes, and arrival times.

## Shared setup

A team shares skills and MCP servers through the project. Commons never shares secrets.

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
- `commons setup approve` stays in the terminal, because the approval is a file on this device and only this device runs the server. Its typed yes protects against accidents, not against an agent running as you. Run agents in a sandbox or as another user for strong isolation.
- `commons run` passes approved servers to the agent and prints one line per server. `commons setup revoke <name>` removes the approval.
- `--env` names a variable the server needs. Each device passes its own value. Commons refuses a command, argument, or URL that looks like a secret.
- An agent can call `propose_skill`. The proposal stays on its device until a person runs `commons share skill <id>`.

## Updates

Agents propose updates to GitHub and Notion. A person approves each one in the web app.

A proposal can close or reopen an issue, set a Notion row's Status to an option it already has, and add one comment. It never closes or merges a pull request, and never changes a title or a body. When a task linked to an issue is done, Commons proposes closing the issue.

- The web app's Updates tab shows each open proposal with the exact change, and Approve and Dismiss. The terminal can't decide one: `commons updates` lists the open proposals, and `commons updates approve` and `dismiss` print the Updates tab's link and exit 2. Updates are approved in the web app, not the terminal. An agent with full access to your account can still act as you. Run agents in a sandbox or as another user for strong isolation.
- A send trusts an approval only when a project member made it.
- `commons run` and `commons connect` send approved updates while `GITHUB_WRITE_TOKEN` or `NOTION_WRITE_TOKEN` is set. `commons updates send --token-stdin` sends them once. `commons run` keeps both tokens out of the agent's environment.
- A write token is separate from the read token. For GitHub, use a fine-grained token with Issues set to read and write. For Notion, make a second connection with Update content and Insert comments.
- A send reads the item first. If the item's state changed since the proposal, the send changes nothing.

### Sources coming next

None of these work yet. This is how each would connect. An Obsidian vault already works as a local folder, through [`commons connect folder`](#commons-connect-folder).

| Source | How it would connect | Runs where |
| --- | --- | --- |
| Google Docs and Drive | Google's API, with a read-only OAuth scope | Browser and daemon |
| Linear | GraphQL API, with a read-only key | Browser and daemon |
| Jira and Confluence | REST API, with a read-only token | Daemon |
| Slack | The channels you pick, with a read-only bot token | Daemon |
| Asana | REST API, with a read-only token | Daemon |

Each source becomes the same kind of item in the graph, so agents, the board, `why`, and `check` work across all of them.

Next: more sources, then Commons for teams.

## Build the presentation video

The presentation video is built from `video/`. [video/presentation.md](../video/presentation.md) has the script and what each shot shows. Most of it is recorded, not drawn: `video/record_site.mjs` drives the live site with Playwright at 1920 by 1080, including a real `commons run` of the scripted agent shown live in the Agent tab. The animated parts read the committed sample. `video/facts.mjs` and `video/real_graph.mjs` read `data/billing-rewrite.rl` through Relate's Node.js build and time `check` and the "why" traversal, and `video/grow_graph.mjs` replays the sample's events into a fresh store. The render stops if the narration disagrees with what they found.

The steps need Node.js 22.12 or later, [uv](https://docs.astral.sh/uv/), and ffmpeg, cairo, and pango (macOS: `brew install ffmpeg cairo pango pkgconf`). Run them from the repo root:

```sh
npm ci --registry=https://registry.npmjs.org/ && npx tsc -b
uv run --no-project --with fonttools --with brotli python video/fonts.py            # Newsreader as TTF, from the web app's copy
uv run --no-project --with kokoro-onnx --with soundfile python video/narration.py   # the voice, local Kokoro TTS
node video/record_site.mjs                       # the site takes: morning, agentlive, guide, assistant
node video/test_count.mjs && node video/facts.mjs   # the counts and timings, measured before the render
uv run --with manim --with networkx manim -qh --media_dir video/media video/presentation.py Story Product GrowGraph Chain Check Terminals Proof EndCard
uv run --no-project --with pillow python video/assemble.py              # the presentation video in ~/Downloads/commons-video/, and video/presentation.srt
uv run --no-project --with faster-whisper python video/transcript_check.py   # the audio says what the captions say
```

The first frame is the YouTube cover, read from `~/Downloads/commons-video/youtube-cover-clay.png` (not committed). `presentation.py` reads `facts.json` if it was measured within the hour, otherwise runs `facts.mjs`, and runs `real_graph.mjs` and `grow_graph.mjs`, with the `node` on PATH, or with `$NODE`. The recordings, renders, voice clips, and generated JSON are not committed.

## Measure the why traversal

The README's time comes from this command, run from a clone after `npm ci`. It opens the committed 56-event store read-only through Relate's Node.js build. It prints the 7 rows of the 3 hops, then times 200 runs after 20 warm-up runs and prints the median.

```sh
node --input-type=module -e '
import { Database } from "@relate/relate";
const c = Database.open("data/billing-rewrite.rl", { readOnly: true }).connect();
const why = "MATCH p=(d:Decision {choice:$choice})-[:SUPERSEDES*0..]->(old:Decision) " +
  "OPTIONAL MATCH (old)-[:BASED_ON]->(why) " +
  "RETURN length(p) AS hop, old.choice, coalesce(why.title, why.text) AS why, why.externalId AS ref ORDER BY hop";
const p = { choice: "Use Stripe invoices, not our own PDFs" };
console.table(c.query(why, p).rows);
for (let i = 0; i < 20; i++) c.query(why, p);
const t = [];
for (let i = 0; i < 200; i++) { const s = performance.now(); c.query(why, p); t.push(performance.now() - s); }
t.sort((a, b) => a - b);
console.log(`median of 200 runs: ${((t[99] + t[100]) / 2).toFixed(2)} ms`);
'
```

On an Apple M4 Pro laptop, six runs on Node.js 22.22.2 and 24.14.1 gave medians from 0.09 to 0.13 ms.

The README's `check` time comes from this command, after `npm ci` and `npx tsc -b`. It opens the same store read-only, prints the one flag (the Stripe decision, whose GitHub issue #9 finance edited on Dec 10), then times 200 whole `check` calls after 20 warm-up runs and prints the median.

```sh
node --input-type=module -e '
import { Database } from "@relate/relate";
import { relateNodeStore } from "@commons/core";
import { check } from "@commons/core/tools";
const store = relateNodeStore(Database.open("data/billing-rewrite.rl", { readOnly: true }).connect());
console.log((await check(store)).flags.map((f) => `${f.kind}: ${f.decision.choice}. ${f.reason}`));
for (let i = 0; i < 20; i++) await check(store);
const t = [];
for (let i = 0; i < 200; i++) { const s = performance.now(); await check(store); t.push(performance.now() - s); }
t.sort((a, b) => a - b);
console.log(`median of 200 runs: ${((t[99] + t[100]) / 2).toFixed(2)} ms`);
'
```

On an Apple M4 Pro laptop under load (load average about 16), eight runs on Node.js 22.22.2 and 24.14.1 gave medians from 0.76 to 1.0 ms, 0.84 ms in the middle.

## Rebuild the README animations

The README has two animations, each a Manim scene: [`assets/intro.gif`](../assets/intro.gif), what Commons is, from `video/intro_scene.py`, and [`assets/why.gif`](../assets/why.gif), the "why" query on the sample graph, from `video/why_scene.py`. To rebuild them, with ffmpeg, uv, and Cairo and Pango installed, and after `npm ci`:

```sh
sh video/gif.sh          # both
sh video/gif.sh intro    # one: intro or why
```

Each GIF is 1200 by 675 pixels at 24 frames per second, and loops.

## Where the data lives

The sample project "Billing rewrite" is four days of a team's history, from Mon Dec 7 to the launch on Thu Dec 10, 2026, in [data/sample-events.json](../data/sample-events.json). `data/billing-rewrite.rl` is the same project as a single-file Relate store, [shown as a graph](../assets/sample-graph.png) and described in [data/README.md](../data/README.md). Relate's Node.js build makes it from those events (`npm run sample -w apps/web`). The web app builds the sample from the same events on first visit, and replaces an older sample with the current one.

On your machine, the `commons` command keeps everything in `~/.commons`. The folders are mode 0700 and the files 0600. `COMMONS_HOME` moves the folder.

- `keys.json` holds this device's keys, its name, and its project keys.
- `projects/<id>.rl` is a project's store.
- `projects/<id>.json` holds the project's name, goal, creator, template, and relay.
- `projects/<id>.sources.json` holds the connected Notion pages and GitHub repos and their cursors, never a token.
- `projects/<id>/sync/` holds what sync keeps: the sealed envelopes, the outbox, tombstones of retracted events, the verified manifest chain, the invite ledger, and `status.json`.
- `live.json` holds the token for the local live view.
- `run/` holds the socket other local Commons processes use to reach an open project.
