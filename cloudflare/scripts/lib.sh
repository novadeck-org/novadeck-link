# shellcheck shell=bash disable=SC2034
# SPDX-License-Identifier: AGPL-3.0-or-later
# Shared by deploy.sh and teardown.sh: the token from a file, wrangler on a scratch HOME, the API.
set -euo pipefail
ZONE=novadeck.link
RECORD="*.$ZONE"
ROUTE="*.$ZONE/*"
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ROOT=${DEPLOY_ROOT:-$(cd "$HERE/.." && pwd)}
HERE="$ROOT/cloudflare"
ENV_FILE=${1:-$HOME/.config/tunnel-test/cf.env}

die() { echo "error: $*" >&2; exit 1; }
[ -r "$ENV_FILE" ] || die "no env file at $ENV_FILE"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "CLOUDFLARE_API_TOKEN not set in $ENV_FILE"
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || die "CLOUDFLARE_ACCOUNT_ID not set in $ENV_FILE"

SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT

# wrangler with only what it needs: no real HOME, no metrics.
W() {
  (cd "$HERE" && env -i PATH="$PATH" HOME="$SCRATCH" XDG_CONFIG_HOME="$SCRATCH/.config" WRANGLER_SEND_METRICS=false CI=true \
    CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" ./node_modules/.bin/wrangler "$@")
}

api() {
  curl -sS --fail-with-body -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" "$@"
}
CF=${CF_API:-https://api.cloudflare.com/client/v4}

zone_id() {
  local id
  id=$(api "$CF/zones?name=$ZONE" | jq -r '.result[0].id // empty')
  [ -n "$id" ] || die "zone $ZONE not visible to this token"
  echo "$id"
}

record_id() { # the proxied wildcard AAAA record's id, or nothing
  api "$CF/zones/$1/dns_records?type=AAAA&per_page=100" | jq -r --arg n "$RECORD" '[.result[] | select(.name == $n)][0].id // empty'
}
