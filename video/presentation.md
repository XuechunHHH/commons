# Presentation video: context integrity, a story, a demo, and a guide to trying it (1:51), as built

The cut plays like a person giving a demo. It tells the story in plain words, shows the real product, proves the graph is real, and ends with how to try it. The app shots are recordings of https://commons-memory.pages.dev at 1920 by 1080, the cut's own size, so nothing is enlarged. Each shot is framed on the thing to look at: the browser zooms in on it, a soft spotlight dims the rest, and a thin clay ring marks it. No mouse cursor shows. Bob's agent is a real `commons run` of the scripted agent (`video/scripted-agent.mjs`), with no model and no tokens, shown live in the web app's Agent tab. Build steps: docs/guide.md, "Build the presentation video".

## The cut

| Time | Voice | Screen |
|---|---|---|
| 0:00 | "Ana, Bob, and Chen build an invoicing app, each with an AI agent." | Three people draw in, each with an agent: Claude Code, Codex, Kiro. |
| 0:04 | "Finance asked for PDF invoices, so Ana's agent chose Stripe invoices." | Finance's request, on GitHub: "Invoices as PDFs". Ana's agent's decision, "Use Stripe invoices", links to it. |
| 0:09 | "Then finance added a rule: every PDF must show the VAT number." | The request card changes to "Every PDF must show the VAT number", marked changed. |
| 0:14 | "Bob's agent never heard. It starts building the old way." | Bob's agent points at the old decision: "building the old way". |
| 0:18 | "Agents remember. But is what they remember still true?" | A clay question mark on the decision's link to the request. |
| 0:22 | "That's the problem Commons fixes." | The wordmark. |
| 0:24 | "It's one shared memory for your team's agents, and it checks itself." | The three agents connect to one shared memory, "that checks itself". |
| 0:28 | "So what does Ana see the next morning?" | Live site (label "Ana's project, the next morning"): the Brief loads. |
| 0:32 | "Commons has already found the problem. One decision needs a check." | The view zooms to the To check card: one decision, Changed. |
| 0:36 | "She opens it to see what changed." | She opens the row. |
| 0:40 | "Her decision used the old request. The source now asks for the VAT number." | (label "Her decision, and what changed under it") The view zooms to "The source now". |
| 0:45 | "Now Bob's agent is about to start work." | (label "Bob's agent, a scripted run, live in Commons") The Agent tab, framed on the conversation. |
| 0:48 | "Before building, it checks with Commons. It's told the rule changed." | The agent's message, with the real `check` result: "Rests on GitHub #9, which changed on Dec 10." |
| 0:53 | "So Ana makes a new decision, and the warning clears." | (label "Ana decides again") The decide form, then the Brief's "All 2 decisions hold." |
| 0:56 | "How does Commons know?" | "How does Commons know?" |
| 0:58 | "It's not just a demo. Here are the sample's 56 events, replayed." | Labeled "data/billing-rewrite.rl, the sample's 56 events, replayed in order": each event adds its nodes and relationships, and a counter climbs. |
| 1:02 | "Each event adds its facts, decisions, and links to one graph." | The replay ends at 56 events, 154 nodes, 109 relationships. |
| 1:06 | "It's one Relate file. You can open the same file yourself." | The committed file opened read-only, as data/README.md shows, and the query's real answer: `[ { n: 154 } ]`. |
| 1:10 | "Each decision links to what it replaced, and the facts behind it." | The chain in short labels: Stripe invoices, Render PDFs ourselves, HTML email, Finance: PDF needed, 4 more days; other facts as dots. |
| 1:14 | "So asking why just follows those links: one query on Relate." | The path lights hop by hop; the request is marked changed; why 0.10 ms and check 0.75 ms, measured before the render. |
| 1:19 | "Here's how to try it yourself, in about a minute." | (label "commons-memory.pages.dev") The landing page. |
| 1:22 | "Click Try the sample, or start a project of your own." | The view zooms to "Try the sample" and "Start a project", then clicks Try the sample. |
| 1:26 | "Copy it into a real project to invite teammates." | (label "The sample, in your browser") The Brief, framed on "Copy into a real project". |
| 1:30 | "In Settings, every provider has its own default model." | (label "Settings · Assistant") The provider table: Anthropic, Claude Sonnet 5.5; OpenAI, GPT-6.2 Astra; DeepSeek, DeepSeek V4.1 Flash; Ollama, on this computer. |
| 1:34 | "Ollama runs on your computer, with no key." | The provider picker moves to Ollama. |
| 1:37 | "Save, then click Test connection." | Save and Test connection. |
| 1:39 | "Terminal agents need one line." | `npx @commons-memory/cli run claude`, large. |
| 1:41 | "Claude Code, Codex, and Kiro are tested, and more work too." | "Claude Code · Codex · Kiro, tested, plus Gemini CLI, Qwen Code, and more". |
| 1:45 | "Every agent, every tool, one memory your team can trust." | The end card: Commons, "Context your agents can trust.", the site, and the repo. |

## Where each number and line comes from

| On screen | Source |
|---|---|
| The Brief, the flagged decision, the new decision, the landing page, Settings | `video/record_site.mjs` on the live site |
| Bob's agent and its `check` result | `video/record_site.mjs agentlive`: a real `commons run` on a temporary home whose project is `data/billing-rewrite.rl`, paired to the Agent tab |
| The replay, its counter, and `[ { n: 154 } ]` | `video/grow_graph.mjs`: the sample's events applied one at a time to a fresh store, checked against `data/billing-rewrite.rl`, which it then opens read-only |
| why 0.10 ms, check 0.75 ms | `video/facts.mjs`, the median of 200 runs after 20 warm-ups, measured before the render |
| The chain's short labels | the three decisions and two facts of the why chain, checked against the store by the `Chain` scene |
| The terminal agents | `KNOWN_AGENTS` in `apps/daemon/src/acp/launch.ts` (claude, codex, kiro, gemini, qwen, and more), through `video/test_count.mjs`; the command is the README's |

## Checks

The render stops if the narration disagrees with the data. It checks:
- the three people and their agents;
- Ana's decision;
- exactly one `check` flag, Changed, whose new text has the VAT number and whose old text does not;
- a `check` time from 0.3 to 1.5 ms, measured within the hour;
- that the replay has every sample event, ends at the committed file's counts, and that the file opened read-only gives the same count;
- that the terminal agents on the card are ones `commons run` knows.

The live take refuses to finish without the agent's message.

## Notes

- **The story** is an illustration, with the sample's people, agents, decision, and request.
- **Sources.** If a line ever lists sources, it says: "Agents bring in facts from any tool they read, like Google Docs or Slack, each with its source. Commons watches GitHub, Notion, and markdown folders for changes." No line claims a connector that doesn't exist.
- **Bob's agent** is the scripted agent, labeled "a scripted run" on screen.
- **Hidden on screen:** the Agent tab's Built-in assistant card and end-of-run summary, the Settings notice that the assistant is off, and the notice that Ollama isn't running on the recording machine.
- **The recording browser** allows local network access ahead of time, so the Agent tab can reach `commons run` on 127.0.0.1. A person's browser asks first.
- **The agent shot** holds its last frame about 1.4 s: `commons run` ends the live session about 2 s after the agent's last message, and the view clears.
- **The voice** is local Kokoro `am_michael`. faster-whisper on the final audio finds 0 differences after its spelling list.
- **No pauses:** every shot ends at most 0.6 s after its last line.
- **No system notifications** appear: the takes are headless browser recordings.
