# Deploying the website

The website is static: the landing page at `/`, the app at `/app/`, and a 404 page, all built by `npm run build -w apps/web`. It goes to Cloudflare Pages as the project `commons-memory`, at `https://commons-memory.pages.dev`, its own origin (LLD-09). Deploying waits for the owner's go-ahead. Once deployed, the site is public by design: it holds no project data, and every project lives in each visitor's browser.

## What you need

- A personal Cloudflare account on the free plan, the same one as the hosted relay.
- Node 22 on your `PATH` (`nvm use 22`, or any `^22.12.0`), and a clean checkout of `main` at the commit you deploy.
- A Cloudflare API token with the account permission **Cloudflare Pages: Edit**, limited under "Account Resources" to that one account, with a short expiry. Prefer it to `wrangler login`, which grants Wrangler broad OAuth access to the whole account.

Keep the token in the macOS Keychain, never in a file, an environment variable, or the shell history. `security` prompts for it, so it isn't typed on the command line:

```sh
security add-generic-password -s commons-cloudflare -a "$USER" -w
```

The steps below read it inline, for each Wrangler command that needs it, and never export it. The build and the tests run without it. Revoke the token when you no longer deploy. `wrangler.toml` has no account ID on purpose: pass it on the same command line.

## Steps

From the repo root, in a shell with no Cloudflare variables set:

```sh
node --version                         # v22.x
git status --porcelain                 # prints nothing: deploy only committed code
npm ci
npm run check
npm run assets -w apps/web             # the embedding model, checked by SHA-256, into apps/web/public/models

# The browser tests build apps/web/dist with a local relay and site. Build the real one last,
# with neither override set.
unset VITE_COMMONS_RELAY_URL VITE_COMMONS_SITE_URL
npm run build -w apps/web              # writes apps/web/dist, with dist/_headers and dist/404.html

# Every file must be under Cloudflare Pages' 25 MiB limit. This prints nothing when they are.
find apps/web/dist -type f -size +25M

# Wrangler 4.171.0, pinned with its own lockfile in deploy/, from the public registry, without install scripts.
npm ci --prefix deploy --ignore-scripts --registry=https://registry.npmjs.org/
WRANGLER="$PWD/deploy/node_modules/.bin/wrangler"

# Once: create the Pages project. It must print the project's URL as exactly
# https://commons-memory.pages.dev. If Cloudflare gives another name (the name is taken),
# stop: the app's invite links and the README point at that address.
CLOUDFLARE_API_TOKEN="$(security find-generic-password -s commons-cloudflare -w)" \
CLOUDFLARE_ACCOUNT_ID=<the account ID> WRANGLER_SEND_METRICS=false \
  "$WRANGLER" pages project create commons-memory --production-branch main

# Deploy what the build wrote, tagged with the commit. apps/web/wrangler.toml names the project
# and the folder. Deploy only to `main`: any other branch makes a public preview address.
cd apps/web
CLOUDFLARE_API_TOKEN="$(security find-generic-password -s commons-cloudflare -w)" \
CLOUDFLARE_ACCOUNT_ID=<the account ID> WRANGLER_SEND_METRICS=false \
  "$WRANGLER" pages deploy --branch main --commit-hash "$(git rev-parse HEAD)"
cd -
```

The deploy also prints a per-deployment address, `https://<hash>.commons-memory.pages.dev`. That is a different origin, with its own browser storage, and invite links don't point at it, so don't test invites or sync there.

## Check it

Each path must have exactly one policy, its own. Cloudflare joins duplicate headers into one line with a comma, so these count policies (`default-src`), not lines:

```sh
SITE=https://commons-memory.pages.dev
WORKER=$(ls apps/web/dist/assets/ | grep -E '^worker-[A-Za-z0-9_-]+\.js$')
test "$(echo "$WORKER" | wc -l)" -eq 1 && echo "one worker script: $WORKER"

for page in / /app/ "/assets/$WORKER"; do
  echo "$page: $(curl -sI "$SITE$page" | grep -i '^content-security-policy' | grep -o 'default-src' | wc -l) policy"   # 1 policy
done

# The landing page frames only the video's origin ('none' until there is a video), and starts no worker.
curl -sI "$SITE/" | grep -i '^content-security-policy' | grep -o "frame-src [^;]*\|worker-src [^;]*"

# The app's page reaches only this computer's daemon, never the relay or a provider.
curl -sI "$SITE/app/" | grep -i '^content-security-policy' | grep -o "connect-src [^;]*"

# The worker's script names the hosted relay and the two assistant providers, and no local relay.
curl -sI "$SITE/assets/$WORKER" | grep -i '^content-security-policy' | grep -o "connect-src [^;]*"
#   connect-src 'self' wss://commons-relay.commons-memory.workers.dev ws://127.0.0.1:* https://api.anthropic.com https://api.openai.com
curl -sI "$SITE/assets/$WORKER" | grep -c '127.0.0.1:8791'   # 0

# An unknown path gets the 404 page.
curl -s -o /dev/null -w '%{http_code}\n' "$SITE/no-such-page"   # 404

# The project's production address is exactly commons-memory.pages.dev.
CLOUDFLARE_API_TOKEN="$(security find-generic-password -s commons-cloudflare -w)" \
CLOUDFLARE_ACCOUNT_ID=<the account ID> WRANGLER_SEND_METRICS=false \
  "$WRANGLER" pages project list | grep commons-memory
```

Each response also has `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. If a path shows two policies, the host did not apply the `! Content-Security-Policy` detach in `_headers`. The browser then enforces both: on the landing page the video frame is blocked, and in the app the assistant and sync can't reach their servers. The rest keeps working. Fix the rules before announcing the site.

Then open the site in a browser: the landing page loads, "Try the sample" opens the sample project, "Start alone" opens a new project, and an old address such as `$SITE/#/p/sample-billing-rewrite` goes on to `/app/`.

## The video

When the owner has recorded the video, set `VIDEO_EMBED_URL` in `apps/web/src/landing/config.ts` to its embed URL, such as `https://www.youtube-nocookie.com/embed/<id>`. Commit it, then build, deploy, and run the checks again: `/` should now show `frame-src https://www.youtube-nocookie.com`.

## Undo

In the Cloudflare dashboard, under Workers & Pages > commons-memory > Deployments, roll back to an earlier deployment, and delete the bad one: rolling back changes production, but the bad build stays reachable at its own `<hash>.commons-memory.pages.dev` address until deleted. Deleting the project takes the site down. The site stores nothing: visitors' projects stay in their own browsers.
