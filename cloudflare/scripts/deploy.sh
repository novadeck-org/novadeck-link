#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# The novadeck.link test deploy: open mode, wildcard layout. Run only on the owner's go.
#   cloudflare/scripts/deploy.sh [--built] [env-file]     (default ~/.config/tunnel-test/cf.env)
# --built: install and build are done already (CI does them before the token exists), so skip them.
# Idempotent: a second run redeploys the Worker and leaves an existing DNS record as it is.
BUILT=0
if [ "${1:-}" = "--built" ]; then
  BUILT=1
  shift
fi
if [ $# -gt 1 ] || [ "${1#-}" != "${1:-}" ]; then
  echo "error: usage: deploy.sh [--built] [env-file] (flags first)" >&2
  exit 1
fi
. "$(dirname "$0")/lib.sh"

cd "$ROOT"
git diff --quiet HEAD -- . || die "uncommitted changes: commit first, so COMMIT names the code deployed"
COMMIT=$(git rev-parse --short HEAD)

if [ "$BUILT" = 1 ]; then
  echo "== build ($COMMIT): done before, skipped"
else
  echo "== build ($COMMIT)"
  pnpm install --frozen-lockfile
  pnpm -r build
fi

echo "== bundle check"
W deploy --dry-run --env novadeck-link --outdir "$SCRATCH/dist"

echo "== DNS: $RECORD AAAA 100:: (proxied)"
ZONE_ID=$(zone_id)
if [ -n "$(record_id "$ZONE_ID")" ]; then
  echo "already there"
else
  api -X POST "$CF/zones/$ZONE_ID/dns_records" \
    --data "$(jq -n --arg n "$RECORD" '{type: "AAAA", name: $n, content: "100::", proxied: true, ttl: 1, comment: "novadeck-link relay"}')" \
    | jq -r '"created " + .result.id'
fi

echo "== deploy"
W deploy --env novadeck-link --var "COMMIT:$COMMIT" --message "relay $COMMIT"

echo
echo "Deployed $COMMIT. Smoke check (allow ~10 s for a new route; the first request can get 1104):"
echo "  pnpm --filter @novadeck-link/contract-tests exec node scripts/smoke.ts"
