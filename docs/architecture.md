# Architecture

These diagrams show how Commons fits together: first the whole system, then each layer, then the main workflows. Each name in them is a name in the code. A dashed box, or a "lands with" note, marks a part that an open pull request adds.

The PlantUML sources are in [`docs/architecture/`](architecture/), next to the SVG files. To render them again, run `sh scripts/diagrams.sh`. It runs a pinned PlantUML jar on your own machine.

## 1. Overview

![Agents and sources feed the commons CLI and the web workspace on one machine. Both use core, which writes signed events into the Relate graph and sends encrypted envelopes through the relay to teammates' devices.](architecture/01-overview.svg)

Agents reach Commons through MCP, and `commons run` also starts them over ACP. The CLI and the web workspace share one core, and core writes every change into a Relate graph on the person's own machine. The relay only forwards ciphertext between teammates. Local folders (lands with the folder PR) and `check` (lands with LLD-14) are marked as not merged yet.

## 2. The graph core

![The graph model. Decision SUPERSEDES Decision and is BASED_ON Fact or SourceItem. Fact cites a SourceItem through SOURCE and a Source through SOURCED_FROM, and can CONTRADICT another Fact. WorkItem HAS Task, Task is CLAIMED_BY a Member, and UpdateProposal is FOR a SourceItem. Skill and McpServer are SHARED_BY a Member. Reaffirmation REAFFIRMS a Decision.](architecture/02-graph.svg)

These are the node labels and relationship types in `GRAPH_LABELS` and `RELATIONSHIPS` ([`packages/core/src/projector.ts`](../packages/core/src/projector.ts)), with each one's main properties. A claim is a `CLAIMED_BY` link with an end time, not a node. `Reaffirmation` and `REAFFIRMS` land with LLD-14.

## 3. Events

![The sample's DecisionMade event, its SHA-256 event ID, the encrypted envelope and key record that carry it, and the graph nodes it becomes.](architecture/03-events.svg)

This is the real "Use Stripe invoices" decision from the sample project. Its ID is the SHA-256 of its canonical JSON, without `sig`. On the way out, the event travels in an envelope that the device signs, and its key travels in a separate key record.

## 4. Validation: `check` (lands with LLD-14)

![check reads every current decision and applies four rules: Changed, Contradicted, No evidence, and Agent-only. A person's reaffirmation after a flag's cause drops the flag.](architecture/04-check.svg)

`check(store, input)` reads every current decision in one Cypher query, and flags it under four rules. Closing an issue never counts as a change. Commons checks provenance and consistency, not truth.

## 5. The web workspace

![Tabs elect one owner with a Web Lock and reach it over a BroadcastChannel. The owner's dedicated worker runs core, the embedder, the built-in assistant, the GitHub importer, and the sync client, with Relate's WebAssembly build and the sync store in OPFS.](architecture/05-web.svg)

Only one dedicated worker opens the stores, because OPFS lets one worker open a store. The other tabs send their requests over a BroadcastChannel. Search embeddings come from a model that runs in the worker, and the assistant sends your API key only to the provider you picked.

## 6. The CLI and daemon

![The commons commands, the ACP launcher and its adapter, the MCP server, the store host and its control socket, the live view WebSocket, the source refresh, and the sync service.](architecture/06-daemon.svg)

Relate lets one process open a `.rl` file, so the first Commons process hosts the store. Later processes reach it through a 0600 local socket that also needs a token. Nothing listens on the network except the live view, which binds 127.0.0.1.

## 7. An MCP session

![An agent initializes, lists the tools, then calls brief, check, why, and decide.](architecture/07-mcp-session.svg)

Each read is a Cypher query on the project's store, and each write is one event. `check` and the brief's `to_check` land with LLD-14.

## 8. Sources import

![One import run: fetch, count against budgets, map, scrub secrets, skip retracted or unchanged items with needsWrite, write SourceItemSeen, and save the cursor.](architecture/08-sources.svg)

Every connector uses the same `SourceImport`. A re-import of unchanged items writes no events, and the cursor stays in local settings, never in events. GitHub runs in the browser and the daemon. Notion runs in the daemon only, and local folders land with the folder PR.

## 9. Sync

![Ana's device seals an event, answers the relay's challenge with hello and its bucket hashes, and sends the missing envelopes. The relay checks them, stores the key record first, and forwards them to Bob's device, which verifies and applies them.](architecture/09-sync.svg)

Devices compare one hash per bucket and send only the events the other side lacks. A bucket is an author plus the first hex digit of the event ID, so the relay learns nothing about when anyone worked. Merging is a union of events, so it never fails.

## 10. Proposed updates

![A proposal is proposed, then approved or dismissed. An approved one becomes sent, stale, or failed.](architecture/10-updates-states.svg)

![An agent proposes, a person approves, and a device with a write token reads the item again, then sends or records it as stale.](architecture/10-updates-send.svg)

Commons never writes to GitHub or Notion on its own. A person approves every proposal, and the device that sends it reads the item again first. A hidden marker in the comment stops a send from happening twice after a crash.

## 11. Shared setup

![Ana shares a skill and an MCP server. Bob's agents get the skill at once. Bob approves the server on his device before commons run passes it to his agent.](architecture/11-setup.svg)

A shared skill reaches every agent as an MCP prompt and resource. A shared MCP server runs only after that device's person approves its exact version. Secrets never sync. Only the names of the environment variables do.

## 12. The integrity workflow (lands with LLD-14)

![Ana's agent decides based on GitHub #9. Finance edits #9. Bob's agent calls check and gets a Changed flag. Bob makes a new decision that supersedes the old one, or marks it as still holding.](architecture/12-integrity.svg)

A decision rests on an issue, and the issue changes later. `check` flags the decision as Changed before an agent acts on it. A person then replaces the decision or reaffirms it, and the old decision stays in the history.
