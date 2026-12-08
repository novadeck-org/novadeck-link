# shellcheck shell=bash disable=SC2034
# SPDX-License-Identifier: AGPL-3.0-or-later
# Shared by deploy.sh: the platform check's disposable deployment, the way cloudflare/scripts/lib.sh
# does the test deploy: the token from an env file given as an argument, wrangler on a scratch HOME,
# the API. Never prints the token. Never touches Worker `novadeck-link` or the zone novadeck.link.
#
# The env file (mode 600) holds CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and PLATFORM_CHECK_ZONE:
# a zone that is only for this, with a wildcard certificate (Universal SSL covers *.zone).
set -euo pipefail
die() { echo "error: $*" >&2; exit 1; }

# What a name or domain is, for the production checks: trimmed, lowercased, no trailing dots.
norm() { local v; v=$(printf %s "$1" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]'); while [ "${v%.}" != "$v" ]; do v=${v%.}; done; printf %s "$v"; }
prod_domain() { case "$(norm "$1")" in novadeck.link | *.novadeck.link) return 0 ;; *) return 1 ;; esac; }

ENV_FILE=${1:-}
[ -n "$ENV_FILE" ] || die "usage: deploy.sh <env-file> <action> ..."
shift
[ -r "$ENV_FILE" ] || die "no env file at $ENV_FILE"
case "$(stat -c %a "$ENV_FILE" 2>/dev/null || stat -f %Lp "$ENV_FILE")" in 600 | 400) ;; *) die "$ENV_FILE must be mode 600 (it holds the API token)" ;; esac
# The env file is read first, so it can set only what it is for; the constants below come after it
# and cannot be overridden by it.
unset WORKER WENV HERE ROOT
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
[ -z "${WORKER:-}${WENV:-}${HERE:-}${ROOT:-}" ] || die "$ENV_FILE sets WORKER, WENV, HERE or ROOT: refused (those are fixed; the env file holds only the token, account and zone)"
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd) # cloudflare/
ROOT=$(cd "$HERE/.." && pwd)
WORKER=novadeck-link-platform-check
WENV=platform-check
readonly WORKER WENV HERE ROOT
[ "$(norm "$WORKER")" != novadeck-link ] && [ "$(norm "$WENV")" != novadeck-link ] || die "this tool never touches production's Worker novadeck-link"
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "CLOUDFLARE_API_TOKEN not set in $ENV_FILE"
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || die "CLOUDFLARE_ACCOUNT_ID not set in $ENV_FILE"
[ -n "${PLATFORM_CHECK_ZONE:-}" ] || die "PLATFORM_CHECK_ZONE not set in $ENV_FILE"
ZONE=$(norm "$PLATFORM_CHECK_ZONE")
[ -n "$ZONE" ] || die "PLATFORM_CHECK_ZONE is empty"
if prod_domain "$ZONE"; then die "$PLATFORM_CHECK_ZONE is production's domain: the platform check runs only on a disposable one"; fi
RECORD="*.$ZONE"
ROUTE="*.$ZONE/*"

SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT

# wrangler with only what it needs: no real HOME, no metrics.
W() {
  (cd "$HERE" && env -i PATH="$PATH" HOME="$SCRATCH" XDG_CONFIG_HOME="$SCRATCH/.config" WRANGLER_SEND_METRICS=false CI=true \
    CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" ./node_modules/.bin/wrangler "$@")
}

CF=${CF_API:-https://api.cloudflare.com/client/v4}
case "$CF" in
  https://api.cloudflare.com/client/v4 | http://localhost:* | http://127.0.0.1:* | https://localhost:* | https://127.0.0.1:*) ;;
  *) die "CF_API=$CF: only Cloudflare's API or a localhost URL" ;;
esac
# The token goes to curl on stdin as a config file, never in argv.
api() {
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" | curl -sS --fail-with-body -K - -H "Content-Type: application/json" "$@"
}

zone_id() {
  local id
  id=$(api "$CF/zones?name=$ZONE" | jq -r '.result[0].id // empty')
  [ -n "$id" ] || die "zone $ZONE not visible to this token"
  echo "$id"
}

record_id() { # the proxied wildcard AAAA record's id, or nothing
  api "$CF/zones/$1/dns_records?type=AAAA&per_page=100" | jq -r --arg n "$RECORD" '[.result[] | select(.name == $n)][0].id // empty'
}

RECORD_COMMENT="novadeck-link platform check"
record_comment() { # the wildcard record's comment
  api "$CF/zones/$1/dns_records?type=AAAA&per_page=100" | jq -r --arg n "$RECORD" '[.result[] | select(.name == $n)][0].comment // empty'
}
