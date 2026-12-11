# Deploying the hosted relay

These steps deploy your own copy of the relay to your own Cloudflare account. Your projects then sync through it instead of the hosted relay, with the limits you set below. [Use your relay](#use-your-relay) says how to point Commons at it.

Once deployed, the relay is reachable from the whole internet. It holds only ciphertext, accepts only envelopes signed by keys in a project's manifest, and lists no projects. Its abuse limits are below; read them before you deploy.

## What you need

- A personal Cloudflare account on the Workers Free plan. No payment card is needed.
- A Mac. `deploy/wrangler.sh` reads the API token from the macOS Keychain.
- Node 22.12 or later on 22 on your `PATH` (`nvm use 22`), and a clean clone of `main` at the commit you deploy:

  ```sh
  git clone https://github.com/XuechunHHH/commons.git
  cd commons
  ```

- A `workers.dev` subdomain. A new account picks one once, in the Cloudflare dashboard under Workers & Pages. The relay's address uses it.
- A Cloudflare API token, scoped as below. Prefer it to `wrangler login`, which grants Wrangler broad OAuth access to the whole account.

### The API token

In the Cloudflare dashboard, create an API token from the "Edit Cloudflare Workers" template. Limit "Account Resources" to the one account you deploy to, and give it a short expiry. Keep it in the macOS Keychain, not in a file or the shell history. `security` prompts for the token, so it isn't typed on the command line. `-T ""` makes every read ask you to allow it, and `-U` replaces it when you rotate it:

```sh
security add-generic-password -U -s commons-cloudflare -a "$USER" -T "" -w
```

The deploy goes through `deploy/wrangler.sh`. It reads the token from the Keychain for that one command, never exports or prints it, and stops if the token can't be read, so Wrangler never falls back to an earlier `wrangler login`. It also passes `--env-file /dev/null`, so a stray `.env` file can't change where the token goes. Revoke the token when you no longer deploy. `wrangler.toml` has no account ID on purpose: set `CLOUDFLARE_ACCOUNT_ID` once in the deploy shell. It isn't a secret.

## Steps

From the repo root, in a new shell with no Cloudflare variables and no `.env` files. The first block runs in a subshell with `set -e`, so any failed check stops it without closing your terminal. If it doesn't print "ready to deploy", don't deploy:

```sh
(
set -eu
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 22 && minor >= 12 ? 0 : 1)'   # Node 22.12 or later on 22
test -z "$(git status --porcelain)"                              # deploy only committed code
git fetch origin main
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"    # and only what main has
test -z "$(env | grep -E '^(CLOUDFLARE|WRANGLER)_' || true)"
test -z "$(ls -a .env* apps/relay-worker/.env* 2>/dev/null || true)"

npm ci
npm run check                                  # includes the local workerd tests of the limits
npm run build -w @commons/relay-worker         # writes apps/relay-worker/dist/worker.js and libsodium.wasm

# Wrangler 4.171.0, pinned with its own lockfile in deploy/. deploy/.npmrc keeps install
# scripts off and the registry public, and the flags repeat it.
npm ci --prefix deploy --ignore-scripts --registry=https://registry.npmjs.org/

# Check the upload without deploying: no token needed.
deploy/node_modules/.bin/wrangler deploy --dry-run --outdir /tmp/commons-relay-dry --config apps/relay-worker/wrangler.toml --env-file /dev/null
echo "ready to deploy"
)

# Deploy. The token is read from the Keychain for this one command only.
export CLOUDFLARE_ACCOUNT_ID='<the account ID>'   # paste yours between the quotes
deploy/wrangler.sh deploy --config apps/relay-worker/wrangler.toml
```

The dry run lists the upload (about 1.3 MB, 283 KB gzipped), the two Durable Object bindings `RELAY` and `REGISTRY`, and the limit variables. The deploy prints the URL, `https://commons-relay.<your-subdomain>.workers.dev`. That is the relay's base URL; devices connect to `wss://commons-relay.<your-subdomain>.workers.dev/v1/projects/<project ID>`.

Check it:

```sh
curl https://commons-relay.<your-subdomain>.workers.dev/                  # prints "Commons relay"
curl -i https://commons-relay.<your-subdomain>.workers.dev/v1/projects    # 404: nothing is listed
```

Wrangler is a deploy tool only, outside the workspace, and ships nothing into the Worker. Its pinned dependencies (`deploy/package-lock.json`) include sharp, whose prebuilt libvips is LGPL-3.0, and esbuild, workerd, and fsevents, whose install scripts never run because of `--ignore-scripts`.

## Use your relay

Pass your relay's `wss://` address when you create a project:

```sh
commons connect --new "Billing rewrite" --as Ana --relay wss://commons-relay.<your-subdomain>.workers.dev
```

Or set `COMMONS_RELAY` to it once in your shell. A project keeps the relay it was created with. `commons invite` prints the `--relay` your teammate adds to `commons connect - --as Bo`. The hosted web app connects only to the hosted relay or to a relay on your own computer, so a project on your relay syncs through the CLI.

To change a limit, edit its value under `[vars]` in `wrangler.toml` and deploy again.

## Abuse limits

All of these are `[vars]` in `wrangler.toml`, read by `src/config.ts`. A missing or malformed value falls back to the default, never to "unlimited".

| Variable | Default | What it limits |
|---|---|---|
| `MAX_PROJECTS` | 200 | Projects the relay holds at once. A new project past it gets "relay project limit reached". |
| `MAX_PROJECT_BYTES` | 20 MB | Storage per project. 200 × 20 MB = 4 GB, inside the free plan's 5 GB. To allow 50 MB per project, lower `MAX_PROJECTS` to 90. |
| `CONNECTIONS_PER_MINUTE_PER_IP` | 30 | New connections per IP address (`CF-Connecting-IP`) per minute. IPv6 addresses count by their /64 prefix. |
| `UNJOINED_CONNECTIONS_PER_IP` | 8 | Connections per IP address (IPv6 by /64) that have not sent a valid `hello` yet. One stops counting at its `hello`, or after the 10-second hello timeout. Each `hello` costs one registry request. |
| `MESSAGES_PER_MINUTE_PER_CONNECTION` | 600 | Messages per connection, after a burst of 200. A device catching up gets extra allowance for what its own `need` asks for. |
| `DAILY_CONNECTIONS` | 10,000 | Connections the whole relay accepts per UTC day. |
| `DAILY_MESSAGES` | 600,000 | Messages the whole relay accepts per UTC day. |
| `DAILY_ENVELOPES` | 15,000 | Envelopes the whole relay stores per UTC day. |
| `IDLE_EXPIRY_MS` | 2,592,000,000 (30 days) | How long a project may go without a connection before the relay deletes it. The next device to connect fills it again, but open invites are lost. A longer time keeps more storage in use against `MAX_PROJECTS`. |

The relay fails closed. Over a limit, it answers "relay busy" with `retryAfterMs`: the time until the IP window or the UTC day resets, or until the oldest connection without a `hello` stops counting. The app can show that, and the sync client waits that long before trying again. A Worker instance remembers a refusal and refuses repeats itself, so a client that keeps retrying costs no Durable Object requests. One `RelayRegistry` Durable Object keeps the counts. Project objects take messages and envelopes from small allowances (200 messages, 50 envelopes) granted by the registry, so the budget costs one registry request per allowance, not one per message.

### An extra layer: a Cloudflare rate limiting rule

The limits above run inside the Worker, so each refused connection still costs one Worker request. Cloudflare's WAF rate limiting rules stop requests before the Worker runs, but they apply to a zone, not to `workers.dev`. For this layer, put the relay on a custom domain in a zone on your account (`routes` or `custom_domain` in `wrangler.toml`). Then, under Security > WAF > Rate limiting rules, add one rule (the free plan includes one):

- If the URI path starts with `/v1/projects/`,
- counting by IP address,
- more than 30 requests in 10 seconds,
- then block for 10 seconds.

## What the defaults cost against the free plan

These are the Free plan's daily limits as Cloudflare published them in mid-2026; check its Workers and Durable Objects pricing pages before you deploy. The estimates assume every daily budget is used up, which is the worst case one client can force.

| Quota (per account, per day) | Free plan | Worst case with the defaults |
|---|---|---|
| Worker requests | 100,000 | 10,000 accepted connections. Refused and plain HTTP requests also count, which only the rate limiting rule bounds. |
| Durable Object requests | 100,000 | About 53,000. Each connection costs 2 (registry and project object): 20,000. Incoming WebSocket messages count 20 to 1: 600,000 / 20 = 30,000. Allowance grants: 3,000 for messages, 300 for envelopes. |
| Durable Object duration | 13,000 GB-s | Low. Hibernation keeps idle connections open without counting duration. |
| Rows written | 100,000 | About 71,000. Each stored envelope writes about 4 rows (its row, its key record, and their indexes): 15,000 × 4 = 60,000. The registry writes its counters at most once a minute (1,440). Each active project writes its activity time and expiry alarm at most once an hour (200 × 24 × 2 = 9,600). |
| Rows read | 5,000,000 | Not capped. A project's object reads about 2 rows per stored event each time it wakes. A full 20 MB project holds about 13,000 events, so about 26,000 rows per wake, or about 190 such wakes a day across all projects. |
| SQLite storage | 5 GB | At most 4 GB: 200 projects × 20 MB. Idle projects are deleted after 30 days. |
| Worker CPU | 10 ms per request | The entry Worker only routes and asks the registry. The checks run in Durable Objects, which have their own, higher CPU limit. Each envelope costs one Ed25519 check, and a wake re-checks the manifest chain. Not yet measured on Cloudflare: after the deploy, watch CPU time in the dashboard under Workers > commons-relay > Metrics. |

The Free plan never bills. Past a daily quota, requests fail until 00:00 UTC.

## Undo

- After the first deploy there is no earlier version, so `wrangler rollback` has nothing to go back to. To undo the first deploy, delete the Worker as below.
- After later deploys, `wrangler rollback --config apps/relay-worker/wrangler.toml` goes back to the previous version. Durable Object data stays as it is.
- Deleting the Worker with `wrangler delete` stops the relay. On its own, it may not delete the Durable Objects' stored data: the envelopes, key records, and manifests. To delete that data, first deploy a migration that deletes both classes. Add this to `wrangler.toml` and deploy:

  ```toml
  [[migrations]]
  tag = "v2"
  deleted_classes = ["RelayProjectObject", "RelayRegistry"]
  ```

  Then run `wrangler delete`. Check Cloudflare's Durable Objects migrations documentation first, because a `deleted_classes` migration deletes every object of those classes and cannot be undone.
- Devices keep every event in their local stores and snapshots, so deleting the relay loses nothing that members hold. They reconnect to whichever relay the app names next.

## Other settings in wrangler.toml

- SQLite-backed Durable Objects (`new_sqlite_classes`), the kind the Free plan offers.
- WebSocket hibernation: an object sleeps between messages and keeps its connections.
- `workers_dev = true` and `preview_urls = false`: one public address, no extra URL per version.
- `[observability] enabled = false`: no request logs are stored. The relay itself logs nothing.
- `no_bundle = true`: Wrangler uploads the two files the local tests ran, unchanged.
