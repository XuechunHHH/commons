# Presentation video (1:43 with the part 4 slot), as built

Four parts and an end card: a fast plain-language opening, Commons in one breath, how it works in 3Blue1Brown style, a 22-second slot for the live site recording, and the end card. Times are from `video/presentation.srt`. Every number and name on screen comes from the committed sample, read by `video/facts.mjs`, and the render stops if the narration disagrees with it. Build steps: README, "The video".

The look is light, like the site: paper `#faf9f6`, ink `#1d1c1a`, white cards with a `#e6e2da` hairline and a soft shadow, and clay `#a3482a` only for the thing to look at. Each source has a pastel wash and a text label: agents `#e7f0f7`, GitHub `#f1efea`, Notion `#fbf3db`, tasks `#edf3ec`. Titles are Newsreader, labels Helvetica Neue, Cypher Menlo. Every icon is drawn in `video/look.py`.

## 1. The problem (voice at 1.1x to 1.15x)

| Time | Voice | Screen |
|---|---|---|
| 0:00 | "You don't work with one AI agent anymore." | Three terminal outlines draw in: Claude Code, Codex, Kiro. |
| 0:02 | "Claude Code on Monday. Codex on Tuesday. Two Kiros on Wednesday." | A day over each; a second Kiro splits off. |
| 0:07 | "Each one starts from zero." | Each terminal's memory bubble empties to a dot. |
| 0:09 | "The reasons live in issues, docs, and chats." | The terminals shrink; three cards land: GitHub issue #9 "Finance needs a PDF attached to each invoice", the Notion row "Tell finance about Stripe invoice PDFs", and a chat bubble. |
| 0:11 | "So everyone asks again." | The cards drift apart; a question mark over each agent. |
| 0:13 | "Why did we do this?" | Everything fades into the serif question. |

## 2. Commons

| Time | Voice | Screen |
|---|---|---|
| 0:15 | "Meet Commons." | The question morphs into the wordmark. |
| 0:17 | "Open a URL. Every agent on your team shares one memory." | `commons-memory.pages.dev`; four terminals connect to one "One memory" card, which turns clay. |
| 0:21 | "It reads your GitHub and Notion too." | The issue #9 and Notion row cards connect to it. |
| 0:26 | "No account. No server reads your data." | The card becomes a browser window; a sealed envelope crosses to a server, "sees ciphertext only". |
| 0:29 | "It runs on Relate, in your browser." | "Relate · WebAssembly" writes in inside the browser. |

## 3. How it works (voice at 1.0x)

| Time | Voice | Screen |
|---|---|---|
| 0:31 | "Each decision, fact, or task becomes one small signed event." | The decision "Use Stripe invoices, not our own PDFs" folds into its event: `kind DecisionMade`, `author ana`, `agent claude`, `hlc 001796402100000-000000-ana`. |
| 0:36 | "Its ID is a hash of its content." | `id = sha256(event) = 3b5b3dc1645c2718…`, the event's ID, which the render checks equals the Decision node's ID. |
| 0:39 | "The sample project's 129 events build one Relate graph." | The event drops onto a timeline of the 9 real events around it (claude, ana), which transform into 12 nodes: "129 events → 9 decisions · 23 facts · 15 tasks · 38 GitHub and Notion items". |
| 0:44 | "Decisions, facts, tasks, issues, and pages, all linked." | The edges draw in, each with its plain word and Relate type: replaces `SUPERSEDES`, based on `BASED_ON`, learned while `LEARNED_WHILE`, cites `SOURCE`, in `IN`. |
| 0:48 | "Two teammates import the same issue." | Ana's and Bob's laptops each pull issue #2, "Invoices off by one cent", which both of them recorded in the sample. |
| 0:50 | "It lands on one node, so every agent sees it." | Both land on one node, which pulses clay: `id = blake2b(project, "github", "commons-sample/billing#2") = d0074b1f0e399f7a…`. The store has one node for it. |
| 0:54 | "Now ask: why did we switch to Stripe invoices?" | The serif question; the traversal's Cypher, small, in mono. |
| 0:57 | "It's one traversal." | What is off the path fades out, and the path slowly grows to fill the frame width. |
| 1:00 | "Back through two older decisions, to issue #9 and four facts." | The key moment, held for 1.6 s: hop by hop in clay, Use Stripe invoices → Render invoice PDFs ourselves with headless Chromium → Email invoices as HTML, with no PDF, then `BASED_ON` to issue #9 and four facts. The measured time in ink, so the clay stays on the path: such as "0.14 ms · median of 200 runs · 6 rows · Relate 1.5.0, Node.js build". |
| 1:06 | "Work offline. A memory is a set of events." | The chain, small, twice, each under its laptop label with a "paused" pill: Ana's laptop, Bob's laptop. One gains a fact, the other a task. |
| 1:09 | "Merging is just union. Any order, same graph." | `A ∪ B = B ∪ A`; the two graphs slide into one; "property-tested: any order, same graph" (`packages/core/src/projector.property.test.ts`). |
| 1:13 | "The relay only sees ciphertext." | Sealed envelopes travel on an arc from Ana's laptop through the relay to Bob's, "relay: ciphertext only". |

## 4. The real site, live (1:16, 22 s)

A placeholder card until the site is recorded. `video/assemble.py` reads `Part4Slot.mp4`, and the recording replaces it. The draft narration is `PART4_DRAFT` in `video/narration.py`, not voiced yet. Issue #N is the issue the recorded proposal closes, filled in from the sample when it is recorded.

| Voice (draft) | Screen (planned) |
|---|---|
| "This is the real site, on the sample project." | `commons-memory.pages.dev`, then Try the sample. |
| "Agents, GitHub, and Notion, together on one board." | The board, with each card's source mark. |
| "Open an issue. See the decision it led to, and why." | A GitHub card opens on what the memory knows, then the decision's chain. |
| "An agent finished the task, so Commons proposes closing issue #N." | The Updates tab, its count badge, and the proposal: "State: open → closed", the comment, and the reason. |
| "Nothing is sent on its own. A person approves each update." | The cursor on Approve. |
| "Approve it, and the issue closes on GitHub." | The proposal shows sent. This line holds only if the recording browser has a GitHub write token; without one, the line becomes "Approve it, and a device with a write token sends it." |

## End

| Time | Voice | Screen |
|---|---|---|
| 1:38 | "Commons, on Relate. One memory for every agent on your team." | The wordmark, "on Relate", "One memory for every agent on your team." (the same words as the voice), `commons-memory.pages.dev`, and the repo link. |

## Where each number comes from

| On screen | Source |
|---|---|
| 129 events, and the 9 events on the timeline | `data/sample-events.json` |
| 9 decisions, 23 facts, 15 tasks, 38 GitHub and Notion items | node counts in `data/billing-rewrite.rl` |
| The decision chain, issue #9, and the four facts | the traversal on `data/billing-rewrite.rl` |
| Issue #2 and its two importers | the `SourceItemSeen` events, and the one node with that external ID |
| `3b5b3dc1…`, `d0074b1f…` | `eventId` and `sourceEntityId` from `@commons/core`, checked against the store |
| The traversal time | median of 200 timed runs after 20 warm-up runs, measured by `video/facts.mjs` on each render, so it changes a little between renders |

## Changes from the plan

- The "why" chain reaches issue #9 and four facts, not a Notion row: no Notion row is on the chain in the sample. The Notion row and page appear in the graph through the fact that cites them.
- Event IDs are SHA-256, not BLAKE2b; source item IDs are BLAKE2b-256. The screen shows each one.
- The two-teammate import uses issue #2, the first issue in the sample that two people imported. Only Ana imported issue #9.
- The traversal is timed on Relate's Node.js build over the committed file.

## Production

- Voice: local Kokoro `am_michael`. Spoken overrides: "re-late" for Relate, "Keeros" for Kiros, "issue number nine" for issue #9. Part 1 plays at 1.1x to 1.15x, parts 2 and 3 at 1.0x to 1.1x.
- Captions: burned in and in the SRT, then checked against a faster-whisper transcript of the final audio (`video/transcript_check.py`, 0 differences after its spelling list: "clawed" for Claude, "Keros" for Kiros, "cipher text").
- No third-party music, images, logos, or illustrations.

## Before the next render

`narration.py` and the scenes are ahead of the committed SRT and of the last cut: part 2's GitHub and Notion line, "and four facts", the single clay focus, the larger push in, the tab stops, the pills, the envelope arc, and the end card wording. The next run of the build steps regenerates the voice, the SRT, and the cut.
