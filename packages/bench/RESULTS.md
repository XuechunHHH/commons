# LLD-01 results: Relate 1.5.0 in Node.js and in the browser

These numbers come from the JSON files in [results/](results). Each file records its own machine, versions, and time of measurement.

## Machine and versions

| Item | Value |
|---|---|
| Machine | Apple M4 Pro, 14 cores, 48 GiB memory, macOS (Darwin 25.6.0), arm64 |
| Node.js | 22.22.2 |
| Browser | Chromium 159.0.8154.6, headless, through Playwright 1.65.2 |
| Relate | `@relate/relate` 1.5.0 and `@relate/relate-wasm` 1.5.0 |
| Embedding | `onnxruntime-web` 1.31.1 (wasm backend, 1 thread), `@huggingface/tokenizers` 0.2.0 |
| Seed | 20261204 |

## How to run

```sh
npm run bench -w packages/bench -- --events 100000 --compare-directory --projects --concurrency
npm run bench -w packages/bench -- --events 1000000
npx playwright install chromium   # once, because .npmrc sets ignore-scripts
npm run bench:browser -w packages/bench -- --events 100000
```

Every Node.js measurement runs in its own child process, so memory numbers start from an empty heap. A child that runs longer than 20 minutes is killed and recorded as a timeout. CI runs the whole Node.js bench at 1,000 events as a smoke test (`src/node/smoke.test.ts`, about 5 seconds).

## The generated project

The generator (`src/gen/generator.ts`) is deterministic. Events come in the proportions of a busy project: 60% facts, 15% decisions, and 25% work item and task events. Each fact has a random unit-length 384-dimension embedding, stored as a `FLOAT32` vector with a cosine vector index. One decision chain is 51 decisions long, so the `SUPERSEDES` query walks 50 hops. The store keeps one `Event` node per event plus the graph built from it (members, entities, facts, sources, decisions, work items, tasks). At 100,000 events that is 245,606 nodes and 251,840 relationships.

Events are written 1,000 per batch, one transaction per batch in Node.js. Relate's Node.js build refuses a parameter set over 16 MiB, so larger batches fail.

## Question 1: can one project live in one single-file store?

| Events | Store | Write time | Events per second | Peak memory while writing | File size | Open time (fresh process) | Memory after open |
|---|---|---|---|---|---|---|---|
| 100,000 | single `.rl` file | 16.9 s plus 4.8 s checkpoint | 5,925 | 956 MiB | 950 MB | 1.53 s | 998 MiB |
| 100,000 | directory (for comparison) | 18.0 s plus 5.3 s checkpoint | 5,549 | see the JSON | 417 MB | not measured | not measured |
| 1,000,000 | single `.rl` file | Timed out at the 20-minute limit after 950,000 events (19.8 min) | 429 over the last 50,000 | 4,057 MiB at 950,000 | 7.6 GB at 950,000 | not reached | not reached |

The 1,000,000-event run did not finish within 20 minutes, so it has no checkpoint, open time, or query times. `writeProgress` in `node-1000000.json` records each 50,000 events. Throughput fell from 6,358 events per second for the first 50,000 to 429 for the last, so 1,000-event bulk transactions get about 15 times slower as the store grows. That run predates the split below, so it does not show which part slowed down.

The 100,000-event run times statements and commits separately (`statementMs` and `commitMs` in `writeProgress`). Statement time stayed flat at 4.5 s per 50,000 events, and commit time grew from 3.1 s to 4.4 s. The slowdown is in committing each 1,000-event transaction, and the bench did not vary the transaction size or measure single interactive writes on a large store.

The `.rl` file is 2.3 times the size of a directory store holding the same graph, and a second checkpoint doesn't shrink it (checked at 10,000 events). Relate's ADR-0074, which defines the single-file format, leaves compaction out.

## Question 2: how fast are the queries?

Each query runs once, then 20 more times. The table shows the median of those 20, with the first run in brackets. The first run comes after a full count of nodes and relationships, so it is not a cold-cache number. Node.js is a fresh process that reopened the 100,000-event store. The browser is a fresh dedicated worker that reopened the same project from OPFS.

| Query | Node.js, 100,000 events | Browser, 100,000 events |
|---|---|---|
| `SUPERSEDES` chain, 50 hops, with each decision's facts | 0.83 ms (1.6 ms) | 1.3 ms (11 ms) |
| Decisions current as of a time, `OPTIONAL MATCH` form | 17 ms (19 ms) | 42 ms (65 ms) |
| The same, `NOT EXISTS` subquery form | 409 ms (400 ms) | 1,733 ms (1,761 ms) |
| 20 newest facts about an entity as of a time | 0.17 ms (1.8 ms) | 0.3 ms (4.3 ms) |
| Vector search, top 10 of about 60,000 facts, plus author and decisions | 10 ms (84 ms) | 63 ms (196 ms) |

The all-projects page over 20 stores of 10,000 events each, in Node.js:

| Measurement | Result |
|---|---|
| Open all 20 stores read-only | 2.9 s in total, slowest store 156 ms |
| Memory after opening all 20 | 1,347 MiB |
| One page: the overview query on each of the 20 stores | 33 ms median, 50 ms cold |

## Question 3: do two writers on one store lose writes?

Each writer inserts 10,000 uniquely numbered nodes. Lost writes are 20,000 minus the nodes found afterwards.

| Setup | Nodes found | Lost writes | Errors |
|---|---|---|---|
| One process, two connections, auto-commit writes through `queryAsync` from both at once | 20,000 | 0 | none |
| One process, two connections, each write in an explicit transaction that overlaps the other connection's | 20,000 | 0 | none |
| Two processes, one store file | 20,000 | 0, but not concurrent | The second process's open is refused while the first holds the store: 63 refusals over 3.3 s, each `Neo.DatabaseError.General.UnknownError` with the message "internal error". It got the store once the first process exited, so the writes ran one after the other. |
| Two browser workers, one OPFS store | not applicable | not applicable | The second worker's open fails at once with `storage locked: opfs://bench-100000` |

Inserts of different nodes never conflict, so the bench also updates one shared node. In each of 10,000 rounds, both connections read a counter in their own transaction, then both write it back plus one.

| Setup | Counter afterwards | Lost updates | Errors |
|---|---|---|---|
| One process, two connections, overlapping read-then-write on the same node, retrying a refused commit | 20,000 of 20,000 | 0 | Every round, the second commit failed with `Neo.TransientError.Transaction.Outdated`, which is marked retryable (10,000 conflicts, 10,000 retries) |

Relate allows one writer process per store. Inside that process, two connections lose no acknowledged write: when both change the same node, the first commit wins and the second gets a retryable `Outdated` error, so it is refused, never silently lost. The bench doesn't show whether the two `queryAsync` loops ran in parallel inside the engine or one after the other: 20,000 writes took 6.6 s, about the rate of the serial two-process run.

A second process can't open the store while another holds it, and the refusal has no distinct error code. Opening a path whose folder doesn't exist gives the same `UnknownError: internal error`.

## Question 4: the browser

| Measurement | Result |
|---|---|
| Runs in a dedicated worker with OPFS | Yes |
| OPFS on the page thread | Refused: "storage error: OPFS needs a dedicated worker" |
| Write 100,000 events in the worker | 47.4 s, 2,110 events per second |
| OPFS space used | 619 MB in 65 files (a catalog and 64 slot files) |
| WebAssembly memory after writing 100,000 events | 2,566 MiB |
| Reopen 100,000 events from OPFS in a fresh worker, after the writer's worker was terminated (as a crash or a closed tab leaves it) | 17.0 s |
| Close the store cleanly (`free`) in its worker | 4.4 s |
| Reopen after a clean close and a page reload | 17.7 s |
| WebAssembly memory after reopening | 2,243 MiB (2,299 MiB after the clean reopen) |
| `relate_bg.wasm` download | 7.3 MB |

Can the WebAssembly build import an exported `.rl` file? No, not in 1.5.0:

| Attempt | Result |
|---|---|
| An API that takes a file or bytes | None. `RelateDb` has `open`, `execute`, `executeScript`, `reset`, and `free`. |
| `RelateDb.open("opfs://billing-rewrite.rl")` | Refused: the name must be 1 to 64 characters from `[A-Za-z0-9_-]` |
| Copy the `.rl` bytes into an OPFS store's catalog file, then open it | Refused: "corrupt OPFS catalog" |
| Logical import: Node.js exports the graph as JSON, the worker recreates it with `UNWIND` batches | Works. 10,000 events (24,639 nodes, 24,935 relationships, 54 MB of JSON) in 3.2 s, and the counts match. |

An OPFS store is a catalog plus 64 slot files, and the WebAssembly build writes JSON snapshots, while a native `.rl` file is one container with Parquet snapshots. Relate's own documentation describes both formats, and they are not interchangeable.

## Question 5: the embedding model

| Measurement | Result |
|---|---|
| Model | `Xenova/all-MiniLM-L6-v2`, `onnx/model_quantized.onnx`, revision `751bff37` |
| License | Apache-2.0 (the model card, and the `sentence-transformers/all-MiniLM-L6-v2` original) |
| Download | 23.7 MB: the model 23.0 MB, `tokenizer.json` 0.7 MB. Plus 14.8 MB for the onnxruntime wasm binary, which the app serves itself. |
| Download time on this network | 1.4 s |
| Load (tokenizer and inference session) | 177 ms |
| Embed one sentence, cold | 24 ms |
| Embed one sentence, warm | 10 ms median, 11 ms 95th percentile |
| Cosine similarity, "Why did we switch to Stripe invoices?" against a related sentence, and against an unrelated one | 0.716 and 0.114 |
| WebGPU in headless Chromium | No adapter, so these numbers are CPU only |

The bench runs the model with `onnxruntime-web` and `@huggingface/tokenizers` directly, which are the two libraries `@huggingface/transformers` uses in the browser. `@huggingface/transformers` 4.3.2 itself depends on `sharp`, which installs `libvips` binaries under LGPL-3.0-or-later, and the repo's rules allow only MIT, Apache-2.0, BSD, and ISC without the owner's approval. A check outside the repo with `@huggingface/transformers` gave similarities of 0.7165 and 0.1148 for the same sentences, which matches.

## What this means for the design

- **1,000,000 events per project doesn't fit in the browser, and is slow in Node.js.** WebAssembly memory reaches about 2.2 GiB at 100,000 events, and wasm32 can't address more than 4 GiB. In Node.js, writing 950,000 events in 1,000-event transactions took 20 minutes, the last 50,000 at 429 events per second, with a 7.6 GB file and 4 GiB of memory. At 100,000 events the growing cost was in commits, not statements. Whether bigger transactions or single interactive writes slow down the same way was not measured. Plan for 100,000 events per project as the supported size, show the size in the app, and archive or split older history before a project gets there.
- **Opening a large project in the browser is slow.** Reopening 100,000 events from OPFS took 17.0 s. A clean reopen after a page reload took about the same (17.7 s, one run each), so the cost is the reopen itself, not recovery from an unclean stop. A clean close takes 4.4 s, longer than a closing tab can wait, so the app need not wait for it. The app needs a loading state, and the sample project should stay small.
- **The browser can't import `.rl` files.** Export, import, snapshots, and moving between the browser and the daemon need a format both builds read. The measured option is a logical export (the graph as JSON) recreated with Cypher. The event log is the better candidate, because the graph is built from it anyway. The committed `data/billing-rewrite.rl` can be opened by the Node.js build and any Relate install, not by the web app.
- **The `.rl` file is about 9 KB per event and 2.3 times a directory store.** Exports and snapshots should not copy the `.rl` file as it is.
- **Writers must share one process.** Relate's single-writer lease means the daemon must own the store and agents must write through it, which the HLD already plans. In the browser, the worker that holds the OPFS store must be the only writer, which matches the Web Locks plan.
- **Don't read "internal error" on open as "someone else holds the store".** Relate 1.5.0 gives the same code and message for a missing folder. Open code needs its own way to tell a held store apart, such as a lock file next to it, and the missing error code is worth raising with Relate.
- **Every write that updates an existing node needs a retry loop.** Task status, claims, and closing a work item change nodes another connection may change too. The second commit gets a retryable `Outdated` error and must re-read and retry, as the bench does.
- **Write queries in the `OPTIONAL MATCH` form.** The time slider query with `NOT EXISTS` was 24 times slower at 100,000 events in Node.js and 41 times slower in the browser.
- **Vector search plus traversal is fast enough.** 10 ms in Node.js and 63 ms in the browser at about 60,000 facts.
- **The all-projects page works by querying each store**, at 33 ms for 20 projects, but opening 20 stores costs 2.9 s and 1.3 GiB. The daemon should keep stores open, or cache each project's overview.
- **The embedding model is small and fast on CPU.** 23.7 MB to download once and 10 ms per sentence. If the product uses `@huggingface/transformers`, the owner needs to approve its LGPL `sharp` dependency first. Otherwise, use `onnxruntime-web` and `@huggingface/tokenizers` directly, as this bench does.
