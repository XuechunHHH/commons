# Presentation video (1:54), as built

The cut tells the story first, as drawings, then shows the real product: live recordings of the site and real terminal runs. The other animated parts are the real graph from the committed store and one "how it works" beat. Times are from `video/presentation.srt`. Build steps: README, "The video".

The look is light, like the site: paper `#faf9f6`, ink `#1d1c1a`, white cards with a `#e6e2da` hairline and a soft shadow, and clay `#a3482a` only for the thing to look at. Each source has a pastel wash and a text label: agents `#e7f0f7`, GitHub `#f1efea`, Notion `#fbf3db`, tasks `#edf3ec`. Titles are Newsreader, labels Helvetica Neue, code Menlo. `video/assemble.py` draws every caption.

## The cut

The story comes first, in plain words and ink drawings, before any of the app. Every app shot carries a small label saying what it shows.

| Time | Voice | Screen |
|---|---|---|
| 0:00 | "Imagine a small team building a product." | Three people draw in, in ink: Ana, Bob, and Chen. |
| 0:02 | "Each person works with an AI agent." | An agent beside each, drawn as a small terminal. |
| 0:05 | "One uses Claude Code. One uses Codex. One uses Kiro." | The agents get names: Claude Code, Codex, Kiro; a faint fourth reads "Gemini, and others". |
| 0:10 | "One day, Ana and her agent talk for an hour." | A chat bubble beside Ana fills up: "an hour of chat". |
| 0:13 | "They decide to use Stripe invoices, not their own PDFs." | The chat becomes one decision card: "Use Stripe invoices, not our own PDFs". |
| 0:17 | "Bob's agent never hears about it." | A dashed line toward Bob's agent stops short, and his agent fades. |
| 0:20 | "The next day, it starts building PDFs again." | Bob's agent, the next day: "Render invoice PDFs", in clay. |
| 0:23 | "Then a new teammate asks: why did we switch?" | Chen asks "why did we switch?", with a question mark. |
| 0:26 | "The answer is lost in a chat, an issue, and a Notion page." | A chat, GitHub issue #9, and a Notion row scatter and fade. |
| 0:30 | "Commons fixes this." | The wordmark. |
| 0:32 | "It's one shared memory under every agent on the team." | Each person's agent connects to one memory card. |
| 0:36 | "It also reads your GitHub and Notion." | Issue #9 and the Notion row fly into it: "+ GitHub and Notion". |
| 0:38 | "Keep your agents. Commons is the memory under them." | "your agents stay the same". |
| 0:43 | "An agent with no memory answered none of our three questions." | A terminal (label: "An agent with no memory, asked our three questions"): three real Kiro CLI runs in an empty folder, each cut to its command and its answer, played 120× faster as the window says. None finds a source. |
| 0:48 | "Here is that same team, in Commons." | Live site (label: "The same team's project, in Commons"): the sample's Brief. |
| 0:51 | "Ask why, and the answer comes with its sources." | ("The team's memory, asked why") The question is typed; the answer is the decision with its facts and sources. |
| 0:55 | "The board holds everyone's work, with GitHub and Notion." | ("The team's board: Commons, GitHub, and Notion") The Board. |
| 0:59 | "Issue #9 shows the decision it led to, and why." | ("Issue #9, and what the memory knows") Issue #9's panel: the decision based on it, and what refers to it. |
| 1:03 | "Commons proposes updates. A person approves each one." | ("A proposed update, waiting for a person") The Updates tab; Approve on GitHub issue #15, "State: open → closed"; it shows "Needs a write token". |
| 1:11 | "The time slider shows what the team knew on December 8." | ("The project as the team knew it, back in time") The Time slider moves back to Tue, Dec 8. |
| 1:15 | "Two teammates go offline, and each records a decision." | ("Ana's browser and Bob's, offline") Two browsers on a fresh project, joined by invite through the live relay: both pause sync ("Sync paused"), and each records a decision. |
| 1:19 | "Back online, both browsers merge, and nothing is lost." | ("Both back online") Both resume, and each shows both decisions. |
| 1:23 | "Asking Commons' memory instead, two of the three come back sourced." | The score from video/before_after.json: an agent with no memory 0 of 3; Commons' memory 2 of 3. The refund answer is counted as a miss: its top answer was wrong, though the blocker showed under Related facts. |
| 1:28 | "Relate runs in the browser, and in Node.js from one .rl file." | Every node and relationship in data/billing-rewrite.rl (152 and 109), read by video/real_graph.mjs, in a seeded force layout, colored by label with a legend of counts. |
| 1:33 | "The why chain is one traversal, in under a millisecond." | The view zooms in and the why chain lights up in clay. The time measured on this render (such as 0.10 ms, median of 200 runs), 1,378 tests, and 13 known agents. |
| 1:37 | "Commons turns "why did we do this?" into one graph traversal." | The question, and the chain of three decisions lighting hop by hop to issue #9 and four facts. |
| 1:42 | "Next: Google Docs, Obsidian, Linear, Jira, and Slack." | The next sources. |
| 1:46 | "Later, a hosted platform for teams." | A hosted platform, later. |
| 1:49 | "Every agent, every tool, one memory your team owns." | The end card: Commons, on Relate, commons-memory.pages.dev, and the repo. |

## Where each number comes from

| On screen | Source |
|---|---|
| The answers, the board, issue #9, the proposal, the time slider, the merge | `video/record_site.mjs`, recorded on https://commons-memory.pages.dev |
| 0 of 3 for the agent | `video/media/term/kiro-before-*.json`, three real runs of Kiro CLI 3.10.0 |
| 2 of 3 for Commons | the answer take's three answers, scored in `video/before_after.json` |
| 152 nodes, 109 relationships, the label counts | `video/real_graph.mjs` on `data/billing-rewrite.rl` |
| The why chain | the chain query in `video/real_graph.mjs` |
| The traversal time | `video/facts.mjs`, median of 200 runs after 20 warm-ups, measured on each render, so it changes a little |
| 1,378 tests, 13 agents | `video/test_count.mjs`: a vitest run, and `KNOWN_AGENTS` |
| The story's people and agents | `data/sample-events.json`: Ana with Claude, Bob with Codex, Chen with Kiro, and Ana's decision |

The render stops if the narration disagrees with the data: the three people and their agents, Ana's decision, issue #9, "none of our three" and "two of the three", and "under a millisecond". The assembly stops if the time take did not reach the day the narration names.

## Notes

- The before-and-after compares an agent with no memory against asking Commons' memory (the site's Ask), and says so. `commons run kiro` can't open the sample: the command line has no import for it.
- The story (parts 1 and 2) is an illustration of the problem, with the sample's people, agents, and decision. Its details, such as "an hour" and Bob's agent rebuilding PDFs, are told, not data.
- The agent runs and the terminal shots are real output, replayed by `video/term_render.mjs` at the speed the window shows.
- The voice is local Kokoro `am_michael`. Spoken overrides: "re-late" for Relate, "issue number nine", "dot R L file", "P R". The transcript check runs faster-whisper on the final audio with the product's words as a prompt, and lists the spellings it accepts as the same word.
- No third-party music, images, logos, or illustrations.
