#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# The platform check's deploys, on its disposable deployment only. Run only on the owner's go.
#
#   deploy.sh <env-file> up [--commit X] [--mode open|owner] [--drain 0|1] [--forced] [--dry-run]
#   deploy.sh <env-file> rollback [--forced] [--to <version-id>]
#   deploy.sh <env-file> secret            # the new ADMIT_SECRET on stdin, never in argv
#   deploy.sh <env-file> bill <since> <until> <slot,slot,..>   # ISO times and the slot ids a report names: those objects' usage
#   deploy.sh <env-file> down              # deletes the Worker, its route and the DNS record (only if `up` created it)
#
# `up` is a routine deploy (Cloudflare's default 300 s deferral for objects) unless --forced, which
# is `--durable-objects-code-update-mode immediate`. It passes every setting each time, since a
# deploy replaces the vars. Build first: `pnpm install --frozen-lockfile && pnpm -r build`.
. "$(dirname "$0")/lib.sh"

action=${1:-}
[ -n "$action" ] || die "no action"
shift

forced=() commit="" mode=open drain=0 dry=0 to=""
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit=$2; shift 2 ;;
    --mode) mode=$2; shift 2 ;;
    --drain) drain=$2; shift 2 ;;
    --forced) forced=(--durable-objects-code-update-mode immediate); shift ;;
    --dry-run) dry=1; shift ;;
    --to) to=$2; shift 2 ;;
    -*) die "unknown flag $1" ;;
    *) break ;;
  esac
done

case "$action" in
  up)
    [ -f "$ROOT/loader/dist/serve.js" ] || die "build first: pnpm install --frozen-lockfile && pnpm -r build"
    [ -n "$commit" ] || commit="pc-$(git -C "$ROOT" rev-parse --short HEAD)"
    case "$mode" in open | owner) ;; *) die "--mode open|owner" ;; esac
    case "$drain" in 0 | 1) ;; *) die "--drain 0|1" ;; esac
    args=(--env "$WENV" --var "COMMIT:$commit" --var "MODE:$mode" --var "DRAIN:$drain" --var "DOMAIN:$ZONE" --routes "$ROUTE" --message "platform check $commit")
    if [ "$dry" = 1 ]; then
      W deploy --dry-run --outdir "$SCRATCH/dist" "${args[@]}"
      exit 0
    fi
    ZONE_ID=$(zone_id)
    if [ -z "$(record_id "$ZONE_ID")" ]; then
      echo "DNS: creating $RECORD AAAA 100:: (proxied)"
      api -X POST "$CF/zones/$ZONE_ID/dns_records" \
        --data "$(jq -n --arg n "$RECORD" --arg c "$RECORD_COMMENT" '{type: "AAAA", name: $n, content: "100::", proxied: true, ttl: 1, comment: $c}')" >/dev/null
    fi
    W deploy "${args[@]}" ${forced[@]+"${forced[@]}"}
    echo "deployed $commit mode=$mode drain=$drain ${forced[*]:+forced}"
    ;;
  rollback)
    # `wrangler rollback` rolls to the version before the current one unless given an id.
    W rollback ${to:+"$to"} --name "$WORKER" --env "$WENV" --yes --message "platform check rollback" ${forced[@]+"${forced[@]}"}
    ;;
  secret)
    # The value goes in on stdin; wrangler stores it as a secret; nothing prints it.
    value=$(cat)
    [ -n "$value" ] || die "no secret on stdin"
    printf %s "$value" | W secret put ADMIT_SECRET --env "$WENV" >/dev/null
    echo "ADMIT_SECRET set (${#value} bytes)"
    ;;
  bill)
    since=${1:?since}
    until_=${2:?until}
    slots=${3:?the slot ids the report names, comma separated: the query reads only those objects}
    query=$(cat "$HERE/platform-check/queries/bill.gql")
    api -X POST "$CF/graphql" --data "$(jq -n --arg q "$query" --arg a "$CLOUDFLARE_ACCOUNT_ID" --arg s "$since" --arg u "$until_" --arg n "$slots" '{query: $q, variables: {acct: $a, since: $s, until: $u, names: ($n | split(",") | map(select(length > 0)))}}')" \
      | jq '.data.viewer.accounts[0]'
    ;;
  down)
    ZONE_ID=$(zone_id)
    echo "== Worker $WORKER"
    W delete --name "$WORKER" --force || echo "(no Worker, or already deleted)"
    echo "== route $ROUTE"
    for id in $(api "$CF/zones/$ZONE_ID/workers/routes" | jq -r --arg p "$ROUTE" '.result[] | select(.pattern == $p) | .id'); do
      api -X DELETE "$CF/zones/$ZONE_ID/workers/routes/$id" >/dev/null && echo "deleted route $id"
    done
    echo "== DNS $RECORD"
    id=$(record_id "$ZONE_ID")
    if [ -z "$id" ]; then
      echo "none"
    elif [ "$(record_comment "$ZONE_ID")" = "$RECORD_COMMENT" ]; then
      api -X DELETE "$CF/zones/$ZONE_ID/dns_records/$id" >/dev/null && echo "deleted record $id"
    else
      echo "left record $id: it was not made by this tool's up (no comment \"$RECORD_COMMENT\")"
    fi
    ;;
  *) die "unknown action $action" ;;
esac
