#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Removes the test deploy: the Worker and its Durable Object namespace (every slot's state), the
# route if it outlived the Worker, and the DNS record. Then lists what's left on the zone, and
# the account's spend policies, which it never changes.
#   cloudflare/scripts/teardown.sh [env-file]
. "$(dirname "$0")/lib.sh"

ZONE_ID=$(zone_id)
echo "== Worker novadeck-link"
W delete --env novadeck-link || echo "(no Worker, or already deleted)"

echo "== route $ROUTE"
for id in $(api "$CF/zones/$ZONE_ID/workers/routes" | jq -r --arg p "$ROUTE" '.result[] | select(.pattern == $p) | .id'); do
  api -X DELETE "$CF/zones/$ZONE_ID/workers/routes/$id" >/dev/null && echo "deleted route $id"
done

echo "== DNS $RECORD"
id=$(record_id "$ZONE_ID")
if [ -n "$id" ]; then api -X DELETE "$CF/zones/$ZONE_ID/dns_records/$id" >/dev/null && echo "deleted record $id"; else echo "none"; fi

echo "== left on the zone"
api "$CF/zones/$ZONE_ID/workers/routes" | jq -r '"routes: " + ([.result[].pattern] | tostring)'
api "$CF/zones/$ZONE_ID/dns_records?per_page=100" | jq -r '"records: " + ([.result[] | .type + " " + .name] | tostring)'

echo "== spend policies (read only; teardown leaves them)"
api "$CF/accounts/$CLOUDFLARE_ACCOUNT_ID/billing/spend-policies" | jq -c '.result' || echo "(couldn't read them with this token)"
