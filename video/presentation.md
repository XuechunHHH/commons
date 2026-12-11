# Presentation video: context integrity (1:54), as built

This is the script for the next cut. It follows the owner's position for Commons: context integrity, not memory. The hero line is "Context your agents can trust.", and the sub-line is "Your agents remember. Commons checks it's still true." The app shots are recorded on https://commons-memory.pages.dev from main 869849d. Build steps: README, "The video".

The middle follows four layers:

- **The core tech** is a graph database, Relate.
- **The value** is a shared memory that is checked, through `check`.
- **The innovation** is how the memory is stored and queried: events become a graph, and `why` and `check` are graph queries on it.
- **It is complete end to end:** the workspace, the CLI, MCP, integrity, and sources.

The look stays as it is: paper, ink, white cards, one clay accent, and a labeled wash per source. Every app shot has a small label that says what it shows. The total is at most 1:55. The narration is in `video/narration.py`, voiced at about 98 s of speech, and no sentence is longer than 12 words.

## 1. The story (drawn, about 28 s)

| Voice | Screen |
|---|---|
| "Imagine a small team building a product." | Three people draw in: Ana, Bob, and Chen. |
| "Each person works with an AI agent: Claude Code, Codex, or Kiro." | An agent beside each person, named. |
| "Ana's agent decides to use Stripe invoices, not their own PDFs." | A decision card comes out of Ana's agent. |
| "It's based on finance's GitHub issue #9." | Issue #9's card, with a line from the decision to it, labeled "based on". |
| "On December 10, finance changes #9: the PDF needs the VAT number." | The issue card changes: its old line is struck out, and the new line about the VAT number appears. A small tag reads "changed Dec 10". |
| "Bob's agent starts building on the old decision." | Bob's agent picks up the decision card, which still points to the old version of #9. |
| "Agents remember. But is what they remember still true?" | The decision card, with a clay question mark on its link to #9. |

## 2. The product (about 11 s)

| Voice | Screen |
|---|---|
| "Commons checks your agents' shared memory." | The wordmark; the three agents connect to one memory card. |
| "Every fact has a source. Every decision has evidence." | The facts get source tags, and the decision gets evidence links. |
| "Underneath is a graph database, Relate, in your browser or Node.js." | The memory card opens into a small graph, labeled "Relate". |

## 3. The demo (live, about 30 s)

| Voice | Screen (label) |
|---|---|
| "Here is that same team, in Commons." | The sample's Brief ("The same team's project, in Commons"). |
| "The Brief shows one thing to check: a decision whose source changed." | The "To check: 1" card, with the tag Changed ("One thing to check"). |
| "Open it: what the decision used, and what the source says now." | The flagged-decision view: the why chain with the weak hop marked, next to "What the decision used" and "The source now" ("Ana's decision, and the change under it"). |
| "Before building, Bob's agent calls check. It's told #9 changed." | Bob's agent calling `check` and getting "Rests on GitHub #9, which changed on Dec 10." ("Bob's agent asks before it builds"). |
| "A person makes a new decision, and the count goes to zero." | "Make a new decision", then the Brief's clean line ("A person decides again"). |
| "And why is still one graph traversal." | The why chain, briefly ("Why, as one traversal"). |

## 4. The evidence (about 20 s)

| Voice | Screen (label) |
|---|---|
| "One scripted run: the same task, without Commons, then with it." | Two terminals side by side, labeled "One scripted run". |
| "Without it, the agent builds on the stale decision." | The left run builds the PDF without the VAT number. |
| "With check, it stops, and points to the change." | The right run calls `check`, stops, and names GitHub #9 and Dec 10. |
| "On Relate, the check query takes under a millisecond." | The measured `check` time on the sample store, the median of 200 runs on Relate's Node.js build, read by the build, never typed in. |
| "The real graph behind it, from one .rl file." | Every node and relationship in `data/billing-rewrite.rl`, read by `video/real_graph.mjs`, with the flagged decision and #9 lit in clay. |

## 5. How it works, and what is built (about 11 s)

| Voice | Screen (label) |
|---|---|
| "Every write becomes an event in a graph. Why and check query it." | An event becomes a node; the why chain and the `check` rule light up as two queries. |
| "Built end to end: workspace, CLI, MCP, and sources." | A 6-second montage labeled "Built end to end", one cut each: the workspace (Brief, then To check), the CLI (`commons run kiro`), MCP (an agent calling `check`), and Sources (GitHub and Notion). |

## 6. The line to remember, what's next, and the end card (about 13 s)

| Voice | Screen |
|---|---|
| "Every other tool helps agents remember." | Plain serif type. |
| "Commons tells them when what they remember stopped being true." | Plain serif type, with "stopped being true" in clay. |
| "Next: more sources, and a hosted platform for teams." | The next sources, and a hosted platform, later. |
| "Context your agents can trust." | The end card: Commons, the hero line, `commons-memory.pages.dev`, and the repo. |

## The cut, as built

| Time | Voice |
|---|---|
| 0:00 | "Imagine a small team building a product." |
| 0:02 | "Each person works with an AI agent: Claude Code, Codex, or Kiro." |
| 0:08 | "Ana's agent decides to use Stripe invoices, not their own PDFs." |
| 0:13 | "It's based on finance's GitHub issue #9." |
| 0:16 | "On December 10, finance changes #9: the PDF needs the VAT number." |
| 0:23 | "Bob's agent starts building on the old decision." |
| 0:26 | "Agents remember. But is what they remember still true?" |
| 0:30 | "Commons checks your agents' shared memory." |
| 0:32 | "Every fact has a source. Every decision has evidence." |
| 0:36 | "Underneath is a graph database, Relate, in your browser or Node.js." |
| 0:42 | "Here is that same team, in Commons." |
| 0:44 | "The Brief shows one thing to check: a decision whose source changed." |
| 0:48 | "Open it: what the decision used, and what the source says now." |
| 0:53 | "Before building, Bob's agent calls check. It's told #9 changed." |
| 0:58 | "A person makes a new decision, and the count goes to zero." |
| 1:05 | "And why is still one graph traversal." |
| 1:07 | "One scripted run: the same task, without Commons, then with it." |
| 1:12 | "Without it, the agent builds on the stale decision." |
| 1:17 | "With check, it stops, and points to the change." |
| 1:20 | "On Relate, the check query takes about a millisecond." |
| 1:24 | "The real graph behind it, from one .rl file." |
| 1:28 | "Every write becomes an event in a graph. Why and check both query it." |
| 1:33 | "Built end to end: workspace, CLI, MCP, and sources." |
| 1:39 | "Every other tool helps agents remember." |
| 1:42 | "Commons tells them when what they remember stopped being true." |
| 1:46 | "Next: more sources, and a hosted platform for teams." |
| 1:50 | "Context your agents can trust." |

What run B printed, word for word from the real `check` tool: "Commons says: Rests on GitHub #9, which changed on Dec 10. I'm not building on it. A person should decide again first." The flag, the time (0.71 ms on this render, the median of 200 runs over the sample's 2 current decisions), the graph (154 nodes and 109 relationships), and the counts (1,514 tests and 13 agents) are read on each render.

## What changed from the last cut

- The retrieval score ("0 of 3, then 2 of 3") is gone. It argued for memory, not integrity, and it is replaced by one scripted run of `check`.
- The story is now about a source that changed under a decision.

## Checks

The render stops if the narration disagrees with the data. It checks:

- the three people and their agents;
- Ana's Dec 9 decision;
- exactly one `check` flag, Changed, with the reason "Rests on GitHub #9, which changed on Dec 10.";
- the VAT number in #9's new text;
- "about a millisecond", which must be 0.5 to 1.5 ms.

The run recorder refuses run B unless the tool really returned a flag.

## Production

- **Voice:** local Kokoro `am_michael`, with spoken overrides for "re-late", "Keero", "number nine", "December tenth", "dot R L", "C L I", and "M C P".
- **Captions:** drawn by `video/assemble.py`, and checked with `video/transcript_check.py`.
- **The scripted run:** a real recording, labeled as one scripted run.
- **Credits:** no third-party music, images, logos, or illustrations.
