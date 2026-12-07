#!/bin/sh
# Runs the pinned Wrangler (deploy/node_modules) for one command, with the
# Cloudflare API token read from the macOS Keychain for that command only.
# The token is never exported, written, or printed. It stops, without running
# Wrangler, if the token can't be read, so Wrangler never falls back to a
# stored `wrangler login`. `--env-file /dev/null` keeps Wrangler from loading
# a stray .env file, which could change where the token goes.
#
#   export CLOUDFLARE_ACCOUNT_ID=<the account ID>   # once per shell; not a secret
#   deploy/wrangler.sh pages project list
#
# Store the token once (each read then asks you to allow it):
#   security add-generic-password -U -s commons-cloudflare -a "$USER" -T "" -w

set -eu

here=$(cd "$(dirname "$0")" && pwd)
wrangler="$here/node_modules/.bin/wrangler"

if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "Set CLOUDFLARE_ACCOUNT_ID to the Cloudflare account ID first." >&2
  exit 1
fi
if [ ! -x "$wrangler" ]; then
  echo "Install the pinned Wrangler first: npm ci --prefix deploy" >&2
  exit 1
fi

token=$(security find-generic-password -s commons-cloudflare -w) || {
  echo "Couldn't read the commons-cloudflare token from the Keychain." >&2
  exit 1
}
if [ -z "$token" ]; then
  echo "The commons-cloudflare token in the Keychain is empty." >&2
  exit 1
fi

CLOUDFLARE_API_TOKEN="$token" WRANGLER_SEND_METRICS=false exec "$wrangler" "$@" --env-file /dev/null
