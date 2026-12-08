#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Waits until the Worker's last deployment is at least SPACING_S (default 600) seconds old, so
# routine deploys stay 10 minutes apart (design §8, "Deploys"; PROTOCOL.md §1.16's versioning). Read
# only: it lists deployments and changes nothing.
#   cloudflare/scripts/spacing.sh [env-file]
. "$(dirname "$0")/lib.sh"

SPACING_S=${SPACING_S:-600}
WORKER=novadeck-link
# A Worker that doesn't exist yet (never deployed, or torn down) answers 404, code 10007.
if body=$(api "$CF/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$WORKER/deployments" 2>/dev/null); then
  last=$(jq -r '[.result.deployments[]?.created_on] | sort | last // empty' <<<"$body")
elif jq -e '.errors[]? | select(.code == 10007)' <<<"$body" >/dev/null 2>&1; then
  last=
else
  printf '%s\n' "$body" | jq -c '.errors // .' >&2 2>/dev/null || true
  die "couldn't list $WORKER's deployments"
fi
if [ -z "$last" ]; then
  echo "no earlier deployment of $WORKER"
  exit 0
fi
age=$(( $(date -u +%s) - $(date -u -d "$last" +%s) ))
if [ "$age" -ge "$SPACING_S" ]; then
  echo "last deployment $last, ${age}s ago: go"
  exit 0
fi
wait_s=$(( SPACING_S - age ))
echo "last deployment $last, ${age}s ago: waiting ${wait_s}s"
sleep "$wait_s"
