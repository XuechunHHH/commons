# The sample data

`sample-events.json` is the sample project "Billing rewrite": 56 events from four days of a team of 3 and its agents.

`billing-rewrite.rl` is the same project as a single-file Relate store. Relate's Node.js build makes it from `sample-events.json`:

```sh
npm run sample -w apps/web
```

GitHub can't show the store, because it is a binary file. This picture is the graph inside it. A script reads the store and draws it, so nothing in it is drawn by hand (`npx tsc -b packages/core && node video/sample_graph.mjs`).

![The real graph inside data/billing-rewrite.rl: 4 decisions, 7 tasks, 3 members, 11 facts, and 13 GitHub and Notion items, with the "why" chain in clay](../assets/sample-graph.png)

## What's in the store

| Nodes | Count |
| --- | --- |
| Decisions | 4 |
| Facts | 11 |
| Tasks | 7 |
| Members | 3 |
| GitHub items | 9 |
| Notion items | 4 |
| Work items | 1 |
| Events, sources, and other records | 115 |
| All nodes | 154 |

| Relationships | Count |
| --- | --- |
| `BY` | 26 |
| `ABOUT` | 19 |
| `SOURCED_FROM` | 18 |
| `IN` | 11 |
| `BASED_ON` | 7 |
| `HAS` | 7 |
| `DECIDED` | 4 |
| `FOR` | 3 |
| `REFERS_TO` | 3 |
| `SUPERSEDES` | 2 |
| `SOURCE` | 2 |
| `LEARNED_WHILE` | 2 |
| `BECAUSE` | 2 |
| `CLAIMED_BY` | 1 |
| `CONTRADICTS` | 1 |
| `PART_OF` | 1 |
| All relationships | 109 |

## Query it

Open the store read-only and list which decision replaced which, from the repo's root after `npm ci`:

```sh
node --input-type=module -e 'import { Database } from "@relate/relate"; const db = Database.open("data/billing-rewrite.rl", { readOnly: true }); console.table(db.connect().query("MATCH (new:Decision)-[:SUPERSEDES]->(old:Decision) RETURN new.choice AS decision, old.choice AS replaces").rows)'
```
