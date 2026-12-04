# Deploying the hosted relay

Do not deploy without the owner's go-ahead (HLD section 20, "Decision needed before deploying the relay"). Once deployed, the relay is reachable from the whole internet. It holds only ciphertext, accepts only envelopes signed by keys in a project's manifest, and lists no projects.

## What you need

- A personal Cloudflare account on the Workers Free plan. No payment card is needed, and no company account or infrastructure is used.
- Node 22 and this repo, with `npm ci` done.

`wrangler.toml` has no account ID. Wrangler picks the account you log in with. On a machine with several accounts, set `CLOUDFLARE_ACCOUNT_ID` in the shell for the deploy only. Do not commit it.

## Steps

From the repo root:

```sh
npm ci
npm run check                                  # the local workerd test runs as part of it
npm run build -w @commons/relay-worker         # writes apps/relay-worker/dist/worker.js and libsodium.wasm
npx wrangler@4.171.0 login                     # opens a browser to authorize Wrangler
npx wrangler@4.171.0 deploy --config apps/relay-worker/wrangler.toml
```

Wrangler prints the URL, `https://commons-relay.<your-subdomain>.workers.dev`. The web app's relay URL is the same address with `wss://`.

Check it:

```sh
curl https://commons-relay.<your-subdomain>.workers.dev/         # prints "Commons relay"
curl -i https://commons-relay.<your-subdomain>.workers.dev/v1/projects   # 404: nothing is listed
```

Wrangler is run with `npx` at deploy time and is not a dependency of this repo. Wrangler's own dependencies include sharp, whose prebuilt libvips is LGPL-3.0; it runs on your machine only and ships nothing into the Worker.

## Undo

- `npx wrangler@4.171.0 rollback --config apps/relay-worker/wrangler.toml` goes back to the previous version.
- `npx wrangler@4.171.0 delete --config apps/relay-worker/wrangler.toml` removes the Worker. Devices keep every event in their local stores and snapshots, so nothing is lost; they reconnect to whichever relay the app names next.

## Free plan limits that matter

These are the Free plan limits Cloudflare published as of mid-2026, not checked again for this change. Check the current numbers on Cloudflare's Workers and Durable Objects pricing pages before you deploy. Over a daily limit, requests fail until the next day; the Free plan never bills.

| Limit | Free plan | What it means here |
|---|---|---|
| Worker requests | 100,000 per day | Each WebSocket connection is one request to the Worker. |
| Durable Object requests | 100,000 per day | Each connection, and each incoming WebSocket message counted at 20 messages per request, counts. A busy team sends a few thousand messages a day. |
| Durable Object duration | 13,000 GB-s per day | Hibernation keeps idle connections open without counting duration. |
| SQLite storage | 5 GB per account | The relay caps each project at 50 MB and deletes projects idle for 30 days. |
| Rows read / written | 5 million / 100,000 per day | Each stored envelope is one row write. Each time a project's object wakes, it reads every envelope's ID once to build its bucket index. |
| Worker size | 3 MB compressed | The built Worker is about 1.3 MB before compression. |
| CPU time | 10 ms per Worker request | Not measured on Cloudflare yet. Each envelope costs one Ed25519 check in WebAssembly, and a wake re-checks the manifest chain. Measure before inviting judges. |

## Settings in wrangler.toml

- One SQLite-backed Durable Object per project (`new_sqlite_classes`), the kind the Free plan offers.
- WebSocket hibernation: the object sleeps between messages and keeps its connections.
- `workers_dev = true` and `preview_urls = false`: one public address, no extra URLs per version.
- `[observability] enabled = false`: no request logs are stored. The relay itself logs nothing.
- `no_bundle = true`: Wrangler uploads the two files the local test ran, unchanged.
