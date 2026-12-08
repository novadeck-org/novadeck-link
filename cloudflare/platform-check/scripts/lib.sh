# shellcheck shell=bash disable=SC2034
# SPDX-License-Identifier: AGPL-3.0-or-later
# Shared by deploy.sh: the platform check's disposable deployment, the way cloudflare/scripts/lib.sh
# does the test deploy: the token from an env file given as an argument, wrangler on a scratch HOME,
# the API. Never prints the token. Never touches Worker `novadeck-link` or the zone novadeck.link.
#
# The env file (mode 600) holds CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and PLATFORM_CHECK_ZONE:
# a zone that is only for this, with a wildcard certificate (Universal SSL covers *.zone).
set -euo pipefail
WORKER=novadeck-link-platform-check
WENV=platform-check
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd) # cloudflare/
ROOT=$(cd "$HERE/.." && pwd)

die() { echo "error: $*" >&2; exit 1; }
ENV_FILE=${1:-}
[ -n "$ENV_FILE" ] || die "usage: deploy.sh <env-file> <action> ..."
shift
[ -r "$ENV_FILE" ] || die "no env file at $ENV_FILE"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "CLOUDFLARE_API_TOKEN not set in $ENV_FILE"
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || die "CLOUDFLARE_ACCOUNT_ID not set in $ENV_FILE"
[ -n "${PLATFORM_CHECK_ZONE:-}" ] || die "PLATFORM_CHECK_ZONE not set in $ENV_FILE"
ZONE=$PLATFORM_CHECK_ZONE
case "$ZONE" in
  novadeck.link | *.novadeck.link) die "$ZONE is production's domain: the platform check runs only on a disposable one" ;;
esac
RECORD="*.$ZONE"
ROUTE="*.$ZONE/*"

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
