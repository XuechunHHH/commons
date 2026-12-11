# Presentation video: context integrity, a story, a demo, and a guide to trying it (1:59.4), as built

The cut plays like a person giving a demo. It opens on the YouTube cover, tells the story in plain words, shows the real product, proves the graph is real, and ends with how to try it and what runs it. The app shots are recordings of https://commons-memory.pages.dev at 1920 by 1080, the cut's own size, so nothing is enlarged. Each shot is framed on the thing to look at: the browser zooms in on it, a soft spotlight dims the rest, and a thin clay ring marks it. No mouse cursor shows. Bob's agent is a real `commons run` of the scripted agent (`video/scripted-agent.mjs`), with no model and no tokens, shown live in the web app's Agent tab. Build steps: docs/guide.md, "Build the presentation video".

## The cut

| Time | Voice | Screen |
|---|---|---|
| 0:00 | (the first line starts at 0:00.55) | The YouTube cover, `youtube-cover-clay.png` scaled to 1920 by 1080, for 1 s. Its first frame is the PNG with nothing drawn on it; then it pushes in slowly. |
| 0:01 | "Imagine Ana, Bob, and Chen building an invoicing app, each with an AI agent." | Three people draw in, each with an agent: Claude Code, Codex, Kiro. |
| 0:05 | "Their finance team asks, on GitHub, for invoices as PDFs." | The request card: "the finance team's request, on GitHub", "Invoices as PDFs". |
| 0:09 | "So Ana's agent chose Stripe invoices." | Ana's agent's decision, "Use Stripe invoices", links to the request. |
| 0:12 | "Then the finance team added a rule: every PDF must show the VAT number." | The request card changes to "Every PDF must show the VAT number", marked changed. |
| 0:17 | "Bob's agent never heard. It starts building the old way." | Bob's agent points at the old decision: "building the old way". |
| 0:20 | "Agents remember. But is what they remember still true?" | A clay question mark on the decision's link to the request. |
| 0:24 | "That's the problem Commons fixes." | The wordmark. |
| 0:26 | "It's one shared memory for your team's agents, and it checks itself." | The three agents connect to one shared memory, "that checks itself". The card is sized to its text. |
| 0:30 | "So what does Ana see the next morning?" | Live site (label "Ana's project, the next morning"): the Brief loads. |
| 0:32 | "Commons has already found the problem. One decision needs a check." | The view zooms to the To check card: one decision, Changed. |
| 0:36 | "She opens it to see what changed." | She opens the row. |
| 0:38 | "Her decision used the old request. The source now asks for the VAT number." | (label "Her decision, and what changed under it") The view zooms to "The source now". |
| 0:43 | "Now Bob's agent is about to start work." | (label "Bob's agent, a scripted run, live in Commons") The Agent tab, framed on the conversation. |
| 0:45 | "Before building, it checks with Commons. It's told the rule changed." | The agent's message, with the real `check` result: "Rests on GitHub #9, which changed on Dec 10." |
| 0:49 | "So Ana makes a new decision, and the warning clears." | (label "Ana decides again") The decide form, with the reason "The finance team changed the request on Dec 10", then "All 2 decisions hold." |
| 0:52 | "But how did Commons know the decision was outdated?" | The question stays with the story: Ana's decision, its link to the finance team's changed request, and a clay question mark. |
| 0:55 | "Watch the sample's 56 events replay. Each is one signed write." | The cards shrink into the graph. Labeled "data/billing-rewrite.rl, the sample's 56 events, replayed by where they came from". "An event: one signed write, like Ana's agent saving a fact" (`FactAdded, by ana, with claude`). The team's own events draw first, then "agent memories plug in". |
| 0:59 | "Each adds nodes, like decisions and facts, and relationships between them." | "A node: a decision, fact, task, member, or source item" and "A relationship: SUPERSEDES, BASED_ON, SOURCE, CONTRADICTS". "GitHub plugs in", then "Notion plugs in". Each kind has its own colour and a key: people, agent memories (Claude Code, Codex, Kiro), GitHub issues and pull requests, Notion pages and rows, and events, sources, and versions. The counters climb to 56 events, 154 nodes, 109 relationships. |
| 1:04 | "It's one Relate file. You can open the same file yourself." | The committed file opened read-only, as data/README.md shows, and the query's real answer: `[ { n: 154 } ]`. |
| 1:08 | "Each decision links to what it replaced, and the facts behind it." | The chain in short labels: Stripe invoices, Render PDFs ourselves, HTML email, Finance team: PDF needed, 4 more days; other facts as dots. |
| 1:11 | "So asking why just follows those links: one query on Relate." | The path lights hop by hop. Beside it, the graph math, each with its Cypher, small: why, a variable-length walk over SUPERSEDES then BASED_ON (0.11 ms); check, one pass over current decisions comparing source versions (0.7 ms); ask, `db.index.vector.queryNodes`, cosine similarity on all-MiniLM-L6-v2 embeddings, then a walk (10 ms at about 60,000 facts). |
| 1:15 | "And check is one graph query over every current decision." | Labeled "check-decisions.cypher, the real check query, timed on data/billing-rewrite.rl": the committed query, small, line by line, its time on the sample (about 0.5 ms), and "Every current decision" (`:Decision, no newer SUPERSEDES`). |
| 1:19 | "It flags four things: changed, contradicted, no evidence, or agent-only." | Four cards, each with its Relate labels small underneath: Changed (`:SourceItem, via BASED_ON`), Contradicted (`:Fact, CONTRADICTS`), No evidence (`no BASED_ON link`), Agent-only (`:Fact, no firsthand source`). Changed turns clay, "the sample's flag". |
| 1:24 | "You can try all of this yourself, in about a minute." | (label "commons-memory.pages.dev") The landing page. |
| 1:27 | "Click Try the sample, or start a project of your own." | The view zooms to "Try the sample" and "Start a project", then clicks Try the sample. |
| 1:30 | "OpenAI, Anthropic, and DeepSeek just need your API key." | (label "Settings · Assistant") OpenAI picked, with its "OpenAI API key" field shown and empty. No key is typed. |
| 1:34 | "Ollama runs on your computer, with no key." | The provider picker moves to Ollama: "Ollama takes no key." |
| 1:37 | "Save, then click Test connection." | Save and Test connection. |
| 1:39 | "Agents in your terminal need just one line." | `npx @commons-memory/cli run claude`, large, with "Claude Code · Codex · Kiro, tested, plus Gemini CLI, Qwen Code, and more". |
| 1:41 | "Commons watches GitHub, Notion, and markdown folders." | (label "Agents and sources") "Watched now: GitHub, Notion, Markdown folders". |
| 1:45 | "Facts from any other tool keep their link." | "Facts from any tool: Google Docs, Slack, Jira", and a dashed card, "Connectors coming soon: Google Drive, Jira, Confluence, not built yet". |
| 1:47 | "It isn't a mock-up." | Labeled "What runs Commons": cards for the web app (`apps/web, Relate in WebAssembly`), the command line (`@commons-memory/cli`), and the MCP server (`commons mcp, for every agent`). |
| 1:48 | "The web app, the command line, and every agent share one core on Relate." | Each card points to "One core" (`@commons/core: check, why, recall`), which points to Relate. |
| 1:52 | "And over 1,500 tests check it." | "✓ 1,556 tests pass", `npm run check`. |
| 1:55 | "Every agent, every tool, one memory your team can trust." | The end card: Commons, "Context your agents can trust.", the site, and the repo. |

## Where each number and line comes from

| On screen | Source |
|---|---|
| The Brief, the flagged decision, the new decision, the landing page, Settings | `video/record_site.mjs` on the live site |
| Bob's agent and its `check` result | `video/record_site.mjs agentlive`: a real `commons run` on a temporary home whose project is `data/billing-rewrite.rl`, paired to the Agent tab |
| The replay, its counter, and `[ { n: 154 } ]` | `video/grow_graph.mjs`: the sample's events applied one at a time to a fresh store, checked against `data/billing-rewrite.rl`, which it then opens read-only |
| why and check times, and the check query's time | `video/facts.mjs`, the median of 200 runs after 20 warm-ups, measured before the render. The check query is `CHECK_DECISIONS`, checked equal to `packages/core/src/queries/check-decisions.cypher`, run with the parameters `check` passes it |
| ask, 10 ms at about 60,000 facts | `packages/bench/RESULTS.md`, vector search, top 10 of about 60,000 facts, Node.js. The query line is from `ask-vector-facts.cypher`; the sample store has no embeddings to time |
| The replay's groups and colours | each event's `system` (GitHub or Notion) or `agent` in `data/sample-events.json`; a relationship draws once both its ends have, and the counts end at the committed file's |
| 1,556 tests | `video/tests.json`, from `node video/test_count.mjs`, and `npm run check` |
| The sources beat | the README: Commons watches GitHub, Notion, and markdown folders; facts from other tools keep their link. The coming-soon card names no connector that exists |
| The cover | `~/Downloads/commons-video/youtube-cover-clay.png`, not committed |
| The chain's short labels | the three decisions and two facts of the why chain, checked against the store by the `Chain` scene |
| The terminal agents | `KNOWN_AGENTS` in `apps/daemon/src/acp/launch.ts` (claude, codex, kiro, gemini, qwen, and more), through `video/test_count.mjs`; the command is the README's |

## Checks

The render stops if the narration disagrees with the data. It checks:
- the three people and their agents;
- Ana's decision;
- exactly one `check` flag, Changed, whose new text has the VAT number and whose old text does not;
- a `check` time from 0.3 to 1.5 ms, measured within the hour;
- that the replay has every sample event, ends at the committed file's counts, and that the file opened read-only gives the same count;
- that the terminal agents on the card are ones `commons run` knows;
- that the check query shown is the committed file and the narration names its four flags;
- that the test count is at least the 1,500 the voice says;
- that the narration always says "the finance team".

The live take refuses to finish without the agent's message.

## Notes

- **The story** is an illustration, with the sample's people, agents, decision, and request.
- **Sources.** The voice says "Commons watches GitHub, Notion, and markdown folders" and "Facts from any other tool keep their link." No line claims a connector that doesn't exist; the coming-soon card says "not built yet".
- **Bob's agent** is the scripted agent, labeled "a scripted run" on screen.
- **Hidden on screen:** the Agent tab's Built-in assistant card and end-of-run summary, the Settings notice that the assistant is off, and the notice that Ollama isn't running on the recording machine. The OpenAI key field stays empty; the recorder fails if it isn't.
- **The recording browser** allows local network access ahead of time, so the Agent tab can reach `commons run` on 127.0.0.1. A person's browser asks first.
- **The agent shot** holds its last frame about 1.4 s: `commons run` ends the live session about 2 s after the agent's last message, and the view clears.
- **The voice** is local Kokoro `am_michael`. Each clip keeps 0.03 s before its first sound and 0.08 s after its last. faster-whisper on the final audio finds 0 differences after its spelling list.
- **No pauses:** the first line starts 0.55 s into the cover, and no silence in the cut lasts 0.7 s.
- **No graph centrality.** Commons ranks nothing by PageRank or any centrality. Its graph math is the why walk, the check pass, and ask's vector search followed by a walk.
- **No system notifications** appear: the takes are headless browser recordings.
