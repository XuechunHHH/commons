# Presentation video: context integrity, as a presenter's demo (1:55), as built

The cut plays like a person giving a demo. It tells the story in plain words, then hands over to the real product, with a spoken bridge at every scene change. The app shots are recordings of https://commons-memory.pages.dev. Bob's agent is a real `commons run` of the scripted agent (`video/scripted-agent.mjs`), with no model and no tokens. It is shown live in the web app's Agent tab, never in a terminal. Build steps: README, "The video".

## The cut

| Time | Voice | Screen |
|---|---|---|
| 0:00 | "Meet a small team building an invoicing app." | Three people draw in, under "an invoicing app". |
| 0:03 | "Ana, Bob, and Chen each work with an AI agent." | An agent beside each: Claude Code, Codex, Kiro. |
| 0:06 | "Finance asked for invoices as PDFs. Ana's agent decided to use Stripe invoices." | Finance's request, on GitHub: "Invoices as PDFs". Ana's agent's decision, "Use Stripe invoices", links to it. |
| 0:13 | "Then finance added a rule: every PDF must show the VAT number." | The request card changes to "Every PDF must show the VAT number", marked changed. |
| 0:17 | "Bob's agent never heard. It starts building the old way." | Bob's agent points at the old decision: "building the old way". |
| 0:21 | "Agents remember. But is what they remember still true?" | A clay question mark on the decision's link to the request. |
| 0:25 | "That's the problem Commons fixes." | The wordmark. |
| 0:27 | "It's one shared memory for your team's agents, and it checks itself." | The three agents connect to one shared memory, "that checks itself". |
| 0:31 | "Every fact has a source. Every decision has evidence." | A fact with its source, a decision with its evidence links. |
| 0:35 | "So what does Ana see when she opens Commons the next morning?" | Live site (label "Ana's project, the next morning"): the Brief loads. |
| 0:39 | "Commons has already found the problem. One decision needs a check." | The To check card: one decision, Changed. |
| 0:43 | "She opens it to see what changed." | She opens the row. |
| 0:47 | "Her decision used the old request. The source now asks for the VAT number." | (label "Her decision, and what changed under it") What the decision used, against the source now. |
| 0:52 | "Now Bob's agent is about to start work." | (label "Bob's agent, live in Commons") The Agent tab, paired to a real `commons run` of the scripted agent, cropped to the conversation. |
| 0:55 | "Before building, it checks with Commons. It's told the rule changed." | The agent's message, with the real `check` result: "Rests on GitHub #9, which changed on Dec 10." |
| 0:59 | "So Ana makes a new decision, and the warning clears." | (label "Ana decides again") Make a new decision, then the Brief's clean line. |
| 1:03 | "Here's that moment side by side, in a scripted run." | Split screen: "Without Commons · a scripted run" (the agent's own chat, from run A's real output) and "With Commons · the same scripted agent" (the Agent tab conversation). |
| 1:07 | "Without Commons, Bob's agent builds the old PDF, with no warning." | The left side builds from its notes. |
| 1:11 | "With Commons, it stops, and Commons names the change." | The right side stops and names the change. |
| 1:15 | "How does Commons know?" | "How does Commons know?" |
| 1:17 | "Everything the team and the agents write goes into one graph." | The real graph in data/billing-rewrite.rl: 154 nodes and 109 relationships, with a legend. |
| 1:21 | "Each decision links to what it replaced, and the facts behind it." | The chain in short labels: Stripe invoices, Render PDFs ourselves, HTML email, Finance: PDF needed, 4 more days; other facts as dots. |
| 1:25 | "So asking why just follows those links: one query on Relate." | The path lights hop by hop; the request is marked changed; why 0.11 ms and check 0.82 ms, measured before the render. |
| 1:30 | "And it's not just a demo. It's a complete product, for any agent." | Montage with a label per clip: the workspace, the landing page's Works with list, Settings → Shared setup, and the agent's live session. |
| 1:35 | "Every other tool helps agents remember." | Serif type. |
| 1:38 | "Commons tells them when what they remember stopped being true." | Serif type, "stopped being true" in clay. |
| 1:42 | "So what's coming? More places your team already works." | "Coming soon". |
| 1:45 | "Google Docs, Linear, Jira, and Slack. Later, a hosted Commons." | Chips one by one: Google Docs, Linear, Jira, Slack; then a hosted Commons for teams. |
| 1:50 | "Every agent, every tool, one memory your team can trust." | The end card: Commons, "Context your agents can trust.", the site, and the repo. |

## Where each number and line comes from

| On screen | Source |
|---|---|
| The Brief, the flagged decision, the new decision, Works with, Shared setup | `video/record_site.mjs` on the live site |
| Bob's agent and its `check` result | `video/record_site.mjs agentlive`: a real `commons run` on a temporary home whose project is `data/billing-rewrite.rl`, paired to the Agent tab |
| The "Without Commons" chat | run A's real output (`video/record_runs.mjs`), shown by `video/chat_render.mjs` |
| 154 nodes, 109 relationships | `video/real_graph.mjs` on `data/billing-rewrite.rl` |
| why 0.11 ms, check 0.82 ms | `video/facts.mjs`, the median of 200 runs after 20 warm-ups, measured before the render |
| The chain's short labels | the three decisions and two facts of the why chain, checked against the store by the `Chain` scene |

## Checks

The render stops if the narration disagrees with the data. It checks:
- the three people and their agents;
- Ana's decision;
- exactly one `check` flag, Changed, whose new text has the VAT number and whose old text does not;
- a `check` time from 0.3 to 1.5 ms, measured within the hour.

The live take refuses to finish without the agent's message.

## Notes

- **The story** is an illustration, with the sample's people, agents, decision, and request.
- **Run A and run B** are the same scripted agent, labeled "a scripted run" on screen.
- **The recording browser** allows local network access ahead of time, so the Agent tab can reach `commons run` on 127.0.0.1. A person's browser asks first.
- **The Agent tab shots** are cropped to the conversation, from "You asked" through the agent's message, and scaled up.
- **The voice** is local Kokoro `am_michael`. faster-whisper on the final audio finds 0 differences after its spelling list.
- **No pauses:** every shot ends at most 0.6 s after its last line.
- **No system notifications** appear: the takes are headless browser recordings.
