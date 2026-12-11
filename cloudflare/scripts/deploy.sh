#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Main's script and policy govern the selected code artifact, including a rollback.
# Usage: deploy.sh [--built] [--dry-run] [--allow-unreadable-version reason] [env-file]
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
BUILT=0
DRY_RUN=0
OVERRIDE=
while [ $# -gt 0 ]; do
  case "$1" in
    --built) BUILT=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --allow-unreadable-version)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: outage override needs a reason" >&2; exit 1; }
      OVERRIDE=$2; shift 2 ;;
    --*) echo "error: unknown deploy flag $1" >&2; exit 1 ;;
    *) break ;;
  esac
done
[ $# -le 1 ] || { echo "error: expected one env file" >&2; exit 1; }
. "$SCRIPT_DIR/lib.sh"

git -C "$ROOT" diff --quiet HEAD -- . || die "uncommitted changes: commit first, so COMMIT names the code deployed"
COMMIT=$(git -C "$ROOT" rev-parse HEAD)
if [ "$BUILT" = 1 ]; then
  echo "build $COMMIT was supplied"
else
  (cd "$ROOT" && pnpm install --frozen-lockfile && pnpm -r build)
fi

POLICY_FILE=${POLICY_SNAPSHOT:-$SCRATCH/relay-policy.json}
refresh_policy() {
  # The selected artifact can be a rollback. Main supplies the latest policy each time.
  git -C "$ROOT" fetch origin main
  node "$SCRIPT_DIR/policy.mjs" "$ROOT" "$POLICY_FILE" \
    "${RELAY_VERSION_URL:-https://aaaaaaaaaaaaaaaaaaaaaaaaaa.novadeck.link/version}" "$OVERRIDE" > "$SCRATCH/plan.json"
  cat "$SCRATCH/plan.json"
  # Command substitution normally strips final newlines, which are part of the digest.
  POLICY=$(cat "$POLICY_FILE"; printf '.')
  POLICY=${POLICY%.}
}
refresh_policy

echo "bundle check"
W deploy --dry-run --env novadeck-link --outdir "$SCRATCH/dist" --var "COMMIT:$COMMIT" --var "RELAY_POLICY:$POLICY"
if [ "$DRY_RUN" = 1 ]; then
  echo "dry run checked the artifact and policy"
  exit 0
fi

WAITED=0
if [ "$(jq -r '.policyOnly' "$SCRATCH/plan.json")" = true ]; then
  echo "policy-only change: ten-minute spacing does not apply"
else
  bash "$SCRIPT_DIR/spacing.sh" "$ENV_FILE"
  WAITED=1
fi

echo "DNS: $RECORD AAAA 100:: (proxied)"
ZONE_ID=$(zone_id)
if [ -n "$(record_id "$ZONE_ID")" ]; then
  echo "already there"
else
  api -X POST "$CF/zones/$ZONE_ID/dns_records" \
    --data "$(jq -n --arg n "$RECORD" '{type: "AAAA", name: $n, content: "100::", proxied: true, ttl: 1, comment: "novadeck-link relay"}')" \
    | jq -r '"created " + .result.id'
fi
# Waiting and DNS can outlast another policy change. Check main and the live relay again,
# and use these final bytes for both Wrangler and the smoke-check snapshot.
refresh_policy
if [ "$WAITED" = 0 ] && [ "$(jq -r '.policyOnly' "$SCRATCH/plan.json")" != true ]; then
  echo "the refreshed policy no longer permits the spacing shortcut"
  bash "$SCRIPT_DIR/spacing.sh" "$ENV_FILE"
  refresh_policy
fi
W deploy --env novadeck-link --var "COMMIT:$COMMIT" --var "RELAY_POLICY:$POLICY" --message "relay $COMMIT"
echo "Deployed $COMMIT; run the smoke check with this commit and policy snapshot."
