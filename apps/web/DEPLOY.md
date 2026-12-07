# Deploying the website

The website is static: the landing page at `/` and the app at `/app/`, both built by `npm run build -w apps/web`. It goes to Cloudflare Pages as the project `commons-memory`, at `https://commons-memory.pages.dev`, its own origin (LLD-09). Deploying waits for the owner's go-ahead. Once deployed, the site is public by design: it holds no project data, and every project lives in each visitor's browser.

## What you need

- A personal Cloudflare account on the free plan, the same one as the hosted relay.
- Node `^22.12.0 || >=24`, and this repo with `npm ci` done.
- A Cloudflare API token with the account permission **Cloudflare Pages: Edit**, limited under "Account Resources" to that one account. Prefer it to `wrangler login`, which grants Wrangler broad OAuth access to the whole account.

In the shell you deploy from only:

```sh
export CLOUDFLARE_API_TOKEN=<the token>
export CLOUDFLARE_ACCOUNT_ID=<the account ID>
export WRANGLER_SEND_METRICS=false
```

Never commit either value. `wrangler.toml` has no account ID on purpose.

## Steps

From the repo root:

```sh
npm ci
npm run check
npm run assets -w apps/web     # the embedding model, checked by SHA-256, into apps/web/public/models
npm run build -w apps/web      # writes apps/web/dist, with dist/_headers

# Every file must be under Cloudflare Pages' 25 MiB limit. This prints nothing when they are.
find apps/web/dist -type f -size +25M

# Wrangler, installed outside the repo, from the registry, without install scripts.
# The relay's DEPLOY.md uses the same copy.
mkdir -p ~/.commons-deploy && cd ~/.commons-deploy
npm init -y >/dev/null && npm install --ignore-scripts wrangler@4.171.0
cd -

# Once: create the Pages project.
~/.commons-deploy/node_modules/.bin/wrangler pages project create commons-memory --production-branch main

# Deploy what the build wrote. apps/web/wrangler.toml names the project and the folder.
cd apps/web
~/.commons-deploy/node_modules/.bin/wrangler pages deploy --branch main --commit-dirty=true
cd -
```

The deploy prints the deployment's URL. The production site is `https://commons-memory.pages.dev`.

## Check it

```sh
SITE=https://commons-memory.pages.dev

# The landing page: its own policy, which frames only the video's origin ('none' until there is a video).
curl -sI "$SITE/" | grep -i '^content-security-policy'

# The app: the site-wide policy, which reaches only this computer's daemon.
curl -sI "$SITE/app/" | grep -i '^content-security-policy'

# The worker's script: exactly one policy, its own, with the relay and the two assistant providers.
WORKER=$(basename apps/web/dist/assets/worker-*.js)
curl -sI "$SITE/assets/$WORKER" | grep -ci '^content-security-policy'   # prints 1
curl -sI "$SITE/assets/$WORKER" | grep -i '^content-security-policy'
```

Each response also has `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. If the worker's script shows two `Content-Security-Policy` headers, the host did not apply the `! Content-Security-Policy` detach in `_headers`. The browser then enforces both, the assistant and sync can't reach their servers, and the rest of the app keeps working. Fix the rules before announcing the site.

Then open the site in a browser: the landing page loads, "Try Commons" opens the sample project, and an old address such as `$SITE/#/p/sample-billing-rewrite` goes on to `/app/`.

## The video

When the owner has recorded the video, set `VIDEO_EMBED_URL` in `apps/web/src/landing/config.ts` to its embed URL, such as `https://www.youtube-nocookie.com/embed/<id>`, then build and deploy again. The landing page's policy then frames that origin only.

## Undo

In the Cloudflare dashboard, under Workers & Pages > commons-memory > Deployments, roll back to an earlier deployment, or delete the project to take the site down. The site stores nothing: visitors' projects stay in their own browsers.
