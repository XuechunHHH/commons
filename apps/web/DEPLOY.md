# Deploying the website

The website is static: the landing page at `/`, the app at `/app/`, and a 404 page, all built by `npm run build -w apps/web`. It goes to Cloudflare Pages as the project `commons-memory`, at `https://commons-memory.pages.dev`, its own origin (LLD-09). Deploying waits for the owner's go-ahead. Once deployed, the site is public by design: it holds no project data, and every project lives in each visitor's browser.

## What you need

- A personal Cloudflare account on the free plan, the same one as the hosted relay.
- Node 22.12 or later on your `PATH` (`nvm use 22`), and a clean checkout of `main` at the commit you deploy.
- A Cloudflare API token with the account permission **Cloudflare Pages: Edit**, limited under "Account Resources" to that one account, with a short expiry. Prefer it to `wrangler login`, which grants Wrangler broad OAuth access to the whole account.

Keep the token in the macOS Keychain, not in a file or the shell history. `security` prompts for it, so it isn't typed on the command line. `-T ""` makes every read ask you to allow it, and `-U` replaces the token when you rotate it:

```sh
security add-generic-password -U -s commons-cloudflare -a "$USER" -T "" -w
```

Every Wrangler command that needs the token goes through `deploy/wrangler.sh`. It reads the token from the Keychain for that one command, never exports or prints it, and stops if the token can't be read, so Wrangler never falls back to an earlier `wrangler login`. It also passes `--env-file /dev/null`, so a stray `.env` file can't change where the token goes. The token is in the Wrangler process's environment only while that command runs. The build and the tests run without it. Revoke the token when you no longer deploy. `wrangler.toml` has no account ID on purpose: set `CLOUDFLARE_ACCOUNT_ID` once in the deploy shell. It isn't a secret.

## Steps

From the repo root, in a new shell with no Cloudflare variables and no `.env` files. The first block runs in a subshell with `set -e`, so any failed check stops it without closing your terminal. If it doesn't print "ready to deploy", don't deploy:

```sh
(
set -eu
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 22 && minor >= 12 ? 0 : 1)'   # Node 22.12 or later on 22
test -z "$(git status --porcelain)"                       # deploy only committed code
git fetch origin main
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"   # and only what main has
test -z "$(env | grep -E '^(CLOUDFLARE|WRANGLER)_' || true)"
test -z "$(ls -a .env* apps/web/.env* 2>/dev/null || true)"

npm ci
npm run check
npm run assets -w apps/web             # the embedding model, checked by SHA-256, into apps/web/public/models

# The browser tests build apps/web/dist with a local relay and site. Build the real one last,
# with neither override set.
unset VITE_COMMONS_RELAY_URL VITE_COMMONS_SITE_URL
npm run build -w apps/web              # writes apps/web/dist, with dist/_headers and dist/404.html

# The built code has no local relay or site in it. This prints nothing. The app's copy writes a
# local relay as ws://127.0.0.1:<port>, so any match is a real leak.
grep -l '127.0.0.1:8791' apps/web/dist/assets/*.js apps/web/dist/*.html || true
test -z "$(grep -l '127.0.0.1:8791' apps/web/dist/assets/*.js apps/web/dist/*.html || true)"

# Exactly one worker script, the one file `_headers` gives the worker's policy.
set -- apps/web/dist/assets/worker-*.js
test "$#" -eq 1
test -f "$1"

# Every file must be under Cloudflare Pages' 25 MiB limit.
test -z "$(find apps/web/dist -type f -size +25M)"

# Wrangler 4.171.0, pinned with its own lockfile in deploy/. deploy/.npmrc keeps install
# scripts off and the registry public, and the flags repeat it.
npm ci --prefix deploy --ignore-scripts --registry=https://registry.npmjs.org/
echo "ready to deploy"
)

export CLOUDFLARE_ACCOUNT_ID='<the account ID>'   # paste yours between the quotes
WORKER=$(basename apps/web/dist/assets/worker-*.js)
```

The Pages project `commons-memory` already exists, so skip this step. It was created once, before the first deploy, from `apps/web` with this command:

```sh
cd apps/web
../../deploy/wrangler.sh pages project create commons-memory --production-branch main --force
cd -
```

Two things about it, for the record:
- It runs from `apps/web`. From the repo root, Wrangler refuses with "run in the root of a workspace".
- Wrangler 4.171 hands `pages project create` to Pages on Workers, which fails. `--force` creates a classic Pages project instead. It is needed only for create: never pass `--force` to a deploy.

It printed the project's address as exactly `https://commons-memory.pages.dev`. If you ever create the project again and Cloudflare gives another name (the name is taken), stop: the app's invite links and the README point at that address.

Deploy what the build wrote, tagged with the commit. `apps/web/wrangler.toml` names the project and the folder. Deploy only to `main`: any other branch makes a public preview address.

```sh
cd apps/web
../../deploy/wrangler.sh pages deploy --branch main --commit-hash "$(git rev-parse HEAD)"
cd -
```

The deploy also prints a per-deployment address, `https://<hash>.commons-memory.pages.dev`. That is a different origin, with its own browser storage, and invite links don't point at it, so don't test invites or sync there.

## Check it

In the same shell, so `$WORKER` and `CLOUDFLARE_ACCOUNT_ID` are set. Each path must have exactly one policy, its own. Cloudflare joins duplicate headers into one line with a comma, so these count policies (`default-src`), not lines:

```sh
SITE=https://commons-memory.pages.dev

for page in / /app/ "/assets/$WORKER"; do
  echo "$page: $(curl -sI "$SITE$page" | grep -i '^content-security-policy' | grep -o 'default-src' | wc -l | tr -d ' ') policy"
done
#   /: 1 policy
#   /app/: 1 policy
#   /assets/worker-<hash>.js: 1 policy

# The landing page frames nothing (the video is a file on the site), and starts no worker.
curl -sI "$SITE/" | grep -i '^content-security-policy' | grep -o "frame-src [^;]*\|worker-src [^;]*\|media-src [^;]*"
#   media-src 'self'
#   worker-src 'none'
#   frame-src 'none'

# The app's page reaches only this computer's daemon, never the relay or a provider.
curl -sI "$SITE/app/" | grep -i '^content-security-policy' | grep -o "connect-src [^;]*"
#   connect-src 'self' ws://127.0.0.1:*

# The worker's script names the hosted relay, the assistant's four providers (Ollama on this
# computer's port 11434), GitHub's API for source imports, and no local relay.
curl -sI "$SITE/assets/$WORKER" | grep -i '^content-security-policy' | grep -o "connect-src [^;]*"
#   connect-src 'self' wss://commons-relay.commons-memory.workers.dev ws://127.0.0.1:* https://api.anthropic.com https://api.openai.com https://api.deepseek.com http://127.0.0.1:11434 https://api.github.com
curl -sI "$SITE/assets/$WORKER" | grep -c '127.0.0.1:8791'   # 0

# The other two headers, on every response.
curl -sI "$SITE/" | grep -i '^x-content-type-options\|^referrer-policy'
#   x-content-type-options: nosniff
#   referrer-policy: no-referrer

# An unknown path gets the 404 page.
curl -s -o /dev/null -w '%{http_code}\n' "$SITE/no-such-page"   # 404

# The project's production address is exactly commons-memory.pages.dev. This fails if Cloudflare
# named it anything else, such as commons-memory-1a2.pages.dev.
deploy/wrangler.sh pages project list | grep -qE '(^|[^A-Za-z0-9-])commons-memory\.pages\.dev' && echo "address: commons-memory.pages.dev"
```

### What `ws://127.0.0.1:*` also allows

The daemon's live view listens on a random port of `127.0.0.1` (LLD-03), and a local relay on any port its owner picks, so neither policy can name one port. CSP3 (section 6.7.2.9, scheme-part matching) lets a `ws:` source also match `wss:`, `http:`, and `https:`, and no source can say "WebSocket only". So in a browser that follows CSP3 here, the page and the worker may also reach any HTTP port on `127.0.0.1`, such as Ollama's port from the page. Chromium checks only `ws:` and `wss:` against this source and blocks HTTP, as the browser tests check. The risk stays small: both policies run only the site's own scripts (`script-src 'self'`), the site's code calls only the daemon's live view, the relay, and the providers, and a local service still needs CORS to let the site read its answer. A script injected into the site could still send requests to local HTTP services, as any web page can by navigation or a form. Narrowing this needs a fixed live view port, which is a design change to LLD-03.

If a path shows two policies, the host did not apply the `! Content-Security-Policy` detach in `_headers`. The browser then enforces both: on the landing page the video frame is blocked, and in the app the assistant and sync can't reach their servers. The rest keeps working. Fix the rules before announcing the site.

Then open the site in a browser: the landing page loads, "Try the sample" opens the sample project, "Start alone" opens a new project, and an old address such as `$SITE/#/p/sample-billing-rewrite` goes on to `/app/`.

## The video

The video is a file on the site: `apps/web/public/media/commons-demo.mp4`, with its poster and captions next to it, named in `VIDEO` in `apps/web/src/landing/config.ts`. To replace it, build a new cut with `video/` ([docs/guide.md](../../docs/guide.md#build-the-presentation-video)), re-encode it for the web (`ffmpeg -i commons-video.mp4 -c:v libx264 -preset slow -crf 26 -r 30 -c:a aac -b:a 128k -movflags +faststart commons-demo.mp4`), and keep it under the host's 25 MB file limit. The landing page allows media from the site only and frames nothing.

## Undo

In the Cloudflare dashboard, under Workers & Pages > commons-memory > Deployments, roll back to an earlier deployment, and delete the bad one: rolling back changes production, but the bad build stays reachable at its own `<hash>.commons-memory.pages.dev` address until deleted. Deleting the project takes the site down. The site stores nothing: visitors' projects stay in their own browsers.
