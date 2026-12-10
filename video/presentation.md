# Presentation video (1:54), as built

The cut is mostly real: live recordings of the site, and real terminal runs. The animated parts are the real graph from the committed store and a short "how it works". Times are from `video/presentation.srt`. Build steps: README, "The video".

The look is light, like the site: paper `#faf9f6`, ink `#1d1c1a`, white cards with a `#e6e2da` hairline and a soft shadow, and clay `#a3482a` only for the thing to look at. Each source has a pastel wash and a text label: agents `#e7f0f7`, GitHub `#f1efea`, Notion `#fbf3db`, tasks `#edf3ec`. Titles are Newsreader, labels Helvetica Neue, code Menlo. `video/assemble.py` draws every caption.

## The cut

| Time | Voice | Screen |
|---|---|---|
| 0:00 | "Why did we switch to Stripe invoices?" | Live site, the sample's Brief: the question is typed into Ask the project. |
| 0:04 | "Commons answers from your team's memory, with its sources." | The answer: the decision "Use Stripe invoices, not our own PDFs", with its facts and their sources, then the decision it replaced. |
| 0:08 | "Agents forget. So does your team." | A terminal: `kiro-cli chat --no-interactive`, in an empty folder, asked the same question. Real output, played 60× faster, as the window says. |
| 0:11 | "An agent with no memory answered none of our three questions." | The other two questions; each answer says it found no source. |
| 0:17 | "Keep your agents. Commons is the memory under them." | The live landing page (`video/record_site.mjs landing`). |
| 0:20 | "It's for developers running several agents, and their teammates." | The landing page. |
| 0:24 | "Relate runs in the browser, and in Node.js from one .rl file." | A terminal: `node video/why.mjs` runs the why Cypher on `data/billing-rewrite.rl` through Relate's Node.js build, prints the 7 rows of the chain of three decisions, and times it. |
| 0:30 | "One board holds your agents' work, GitHub, and Notion." | Live: the Board, "cards, from Commons, GitHub, and Notion". |
| 0:33 | "Open issue #9. Its decision and the reasons are one click away." | Issue #9's panel, "What the memory knows", then its decision and what it is based on. |
| 0:40 | "Commons proposes updates. A person approves each one." | Live: the Updates tab, "Nothing is sent until someone approves it."; Approve on GitHub issue #15, "State: open → closed". With no write token, it shows "Needs a write token". |
| 0:46 | "Drag back to December 3, and see what the team knew." | Live: the Time slider moves back to Thu, Dec 3; the decisions, tasks, and facts of that hour. |
| 0:53 | "Two teammates pause sync, and each records a decision." | Two browsers on a fresh project, joined by an invite through the live relay: both pause sync; Ana records "Launch on Friday", Bob "Keep the free plan". |
| 1:01 | "Back online, both browsers merge, and nothing is lost." | Both resume, and each shows both decisions. |
| 1:05 | "Asking Commons' memory instead, two of the three come back sourced." | The score of the same three questions (`video/before_after.json`): the agent 0 of 3; Commons 2 of 3. Ask missed the refund blocker, and the card shows that. |
| 1:09 | "The sample's real graph, read from its .rl file by Relate." | Every node and relationship in `data/billing-rewrite.rl` (353 and 221), read by `video/real_graph.mjs`, laid out by a seeded force layout, colored by label with a legend of counts. |
| 1:14 | "Issue #9 reaches one decision, a closed PR, and an open issue." | The impact query: issue #9's `BASED_ON` and `REFERS_TO` neighbors, the Stripe decision, PR #10 (closed), and issue #11 (open), named. |
| 1:19 | "The why chain is one traversal, in under a millisecond." | The view zooms in, and the chain lights up: three decisions, then what they rest on. The time measured on this render (such as 0.10 ms, the median of 200 runs), and the test count from `video/test_count.mjs` (1,359 pass) and the 13 known agents. |
| 1:23 | "Every change is an event, synced in a signed, encrypted envelope." | The decision becomes its event: `kind`, `author`, `agent`, `hlc`, and `id = sha256(event)`, next to a sealed envelope. |
| 1:28 | "Events build a graph that links decisions, people, PRs, and docs." | The event becomes a slice of the graph, with each edge's plain word and Relate type. |
| 1:33 | "Commons turns "why did we do this?" into one graph traversal." | The question, "across every agent, GitHub, and Notion"; the path lights in clay, hop by hop. |
| 1:38 | "Merging is a set union, property-tested to give the same graph." | Two offline graphs merge: `A ∪ B = B ∪ A`, "property-tested: any merge order, same graph". |
| 1:43 | "Next: Google Docs, Obsidian, Linear, Jira, and Slack." | The next sources. |
| 1:46 | "Later, a hosted platform for teams." | A hosted platform, later. |
| 1:49 | "Every agent, every tool, one memory your team owns." | The end card: Commons, on Relate, `commons-memory.pages.dev`, and the repo. |

## Where each number comes from

| On screen | Source |
|---|---|
| The answers, the board, issue #9, the proposal, the time slider, the merge | `video/record_site.mjs`, recorded on https://commons-memory.pages.dev |
| 0 of 3 for the agent | `video/media/term/kiro-before-*.json`, three real runs of Kiro CLI 3.10.0 |
| 2 of 3 for Commons | the answer take's three answers, scored in `video/before_after.json` |
| 353 nodes, 221 relationships, the label counts | `video/real_graph.mjs` on `data/billing-rewrite.rl` |
| The chain and the impact of issue #9 | the two Cypher queries in `video/real_graph.mjs` |
| The traversal time | `video/facts.mjs` (median of 200 runs after 20 warm-ups) and `video/why.mjs`, measured on each run, so it changes a little |
| 1,359 tests, 13 agents | `video/test_count.mjs`: a vitest run, and `KNOWN_AGENTS` |
| `3b5b3dc1…` | `eventId` from `@commons/core`, checked against the Decision node |

The render stops if the narration disagrees with the data: issue #9, "none of our three" and "two of the three", "one decision, a closed PR, and an open issue", and "under a millisecond".

## Notes

- The "with Commons" side uses the site's Ask, not an agent, because `commons run kiro` can't open the sample: the CLI has no import for it, and the sample's events are not a joinable project.
- The agent runs and the terminal shots are real output, replayed by `video/term_render.mjs` at the speed the window shows.
- The voice is local Kokoro `am_michael`. Spoken overrides: "re-late" for Relate, "issue number nine", "dot R L file", "P R". The transcript check runs faster-whisper on the final audio with the product's words as a prompt, and lists the spellings it accepts as the same word.
- No third-party music, images, logos, or illustrations.
