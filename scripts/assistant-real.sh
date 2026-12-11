#!/bin/sh
# Runs apps/web/e2e/assistant-real.spec.ts, the built-in assistant in a clean
# Chromium against a real provider, on macOS. It reads the provider's key
# from the Keychain item commons-<provider>-test straight into the
# environment of the one Playwright command, and never prints it. Ollama
# takes no key. Extra arguments go to Playwright.
#
#   sh scripts/assistant-real.sh anthropic
#   ASSISTANT_REAL_SITE=https://commons-memory.pages.dev sh scripts/assistant-real.sh openai
#
# A real run costs a few cents of the key owner's credit.

set -eu

provider="${1:-}"
case "$provider" in
  anthropic | openai | deepseek | ollama) ;;
  *)
    echo "Usage: sh scripts/assistant-real.sh <anthropic|openai|deepseek|ollama> [playwright args]" >&2
    exit 2
    ;;
esac
shift

cd "$(dirname "$0")/../apps/web"
spec=e2e/assistant-real.spec.ts

if [ "$provider" = ollama ]; then
  ASSISTANT_REAL_PROVIDER=ollama exec npx playwright test "$spec" "$@"
fi

service="commons-$provider-test"
# Without -w, this prints the item's attributes, not the key, so send them nowhere.
if ! security find-generic-password -s "$service" >/dev/null 2>&1; then
  echo "No key in the Keychain under $service. Add one; it asks for the key, so the key stays out of your shell history:" >&2
  echo "  security add-generic-password -U -a \"\$USER\" -s $service -w" >&2
  exit 1
fi

ASSISTANT_REAL_PROVIDER="$provider" \
  ASSISTANT_REAL_KEY="$(security find-generic-password -s "$service" -w)" \
  exec npx playwright test "$spec" "$@"
