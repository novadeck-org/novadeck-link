<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# The platform check

Checks of the Cloudflare relay (protocol `r1`) that the contract suite and the build tests can't
make, because they need Cloudflare itself: its deploys and resets, its hibernation, its buffers.
Design: `tunnel-design.md` §8, "Three layers of relay tests". These are P5's probe scripts
(`backups/tunnel-p5/`), ported to the real relay's admission, knocks and receipts.

**It runs only on a disposable deployment, and only with the owner's go.** That deployment has its
own Worker name (`novadeck-link-platform-check`, the `platform-check` env in `../wrangler.jsonc`)
and its own zone with a wildcard route, never `novadeck-link` or `*.novadeck.link`: `run.ts` and
`scripts/lib.sh` both refuse that domain. It deploys, rolls back, changes secrets and pushes up to
2 GiB, so it costs a little and disturbs whatever else runs there. Run it before a release that
touches deploys or rollback, drain, half-open handling, receipts or the cap, or the owner secret.

## Running

```sh
pnpm install --frozen-lockfile && pnpm -r build          # the deploy bundles loader/dist
node cloudflare/platform-check/run.ts list
node cloudflare/platform-check/run.ts <check>[,<check>|all] --origin 'https://{slot}.<zone>' [--env-file <file>] [flags]
```

TypeScript, run by Node 26 directly. One JSON report on stdout (progress on stderr); exit 1 if any
check fails. Checks that need no deploy take only `--origin`; the others also need `--env-file`.

The env file (mode 600, outside the repo) holds `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
and `PLATFORM_CHECK_ZONE` (the disposable zone, with Universal SSL covering `*.<zone>`). Node never
reads it: `run.ts` runs `scripts/deploy.sh <env-file> <action>`, which sources it like
`cloudflare/scripts/lib.sh` does, runs wrangler on a scratch HOME and never prints the token.

### The deploys in the middle: `scripts/deploy.sh`

```
deploy.sh <env-file> up [--commit X] [--mode open|owner] [--drain 0|1] [--forced]
deploy.sh <env-file> rollback [--forced] [--to <version-id>]
deploy.sh <env-file> secret          # new ADMIT_SECRET on stdin
deploy.sh <env-file> bill <since> <until> <slot,slot,..>   # only those objects
deploy.sh <env-file> down            # Worker, route and the DNS record if `up` made it
```

`up` creates the proxied `*.<zone> AAAA 100::` record if it's missing and runs
`wrangler deploy --env platform-check --var COMMIT/MODE/DRAIN/DOMAIN --routes '*.<zone>/*'`.
Without `--forced` that is Cloudflare's default deferral (300 s) for objects, as CI deploys; with it,
`--durable-objects-code-update-mode immediate`. `rollback` is `wrangler rollback` to the previous
version. `secret` is `wrangler secret put ADMIT_SECRET`, the value on stdin only. Check the setup
once with `deploy.sh <env-file> up --dry-run` (builds the bundle, calls nothing). Not verified until
the first real run: that wrangler takes the route as a plain `--routes` pattern for the zone.

Objects don't report their build, so the checks see a deploy through the front's `/version`
`commit` and through how sockets behave.

## The checks

Drop times are from when the deploy command starts. "Hibernated" means probed once, then idle for
`--hibernate-wait` (20 s, at least 15 off `--local`) with nothing sent until the deploy. The unrelated
pairs of `ack-without-reading` echo a round trip every 500 ms; `slow-receiver` leaves its slot idle
for the pause.

| Check | Deploy | What it proves, and how it passes |
| --- | --- | --- |
| `deploy-deferred` | yes | A routine deploy: the front serves the new commit; a hibernated pair and a control-only host survive and work; a busy pair is dropped with 1006 between 60 and 360 s (P5: +295 s); the host readmits and pairs on the new build; a fresh slot pairs. |
| `deploy-forced` | yes | The same with `--forced`: the busy pair drops within 90 s (P5: at once; versions mix up to about 66 s). |
| `rollback` | yes | Deploys A then B, then rolls back (`--forced` to force it): the front shows A again and the same sockets behave as in `deploy-deferred`. |
| `drain` | yes | Sets up a busy pair with a pending guest in its slot (the host's control socket closed, so the guest waits), a hibernated pair, a lone waiting guest and a control-only host; deploys `DRAIN=1` (`--forced` for a forced one). Passes when: new guest, host and data upgrades get 4007 and `/version`, `/r1/state` say drained; the hibernated pair gets 4007 on both sides at its next message; the busy pair drops with 1006 in the deploy window and the pending guest ends 4007 or 1006; the waiter gets 4007 (not 4000) at its 10-minute alarm (the step lasts about 11 minutes: `--waiter-wait 660`); the control-only host is never closed and its slot refuses new guests with 4007. Then `DRAIN=0` and a fresh pair works within 3 minutes. |
| `half-open` | no | Guest or data socket vanishes with no close frame (1006), slot busy and hibernated: the other half gets `4008 lost` within 20 s and an unrelated pair in the slot and the control socket are untouched. A guest frozen through a TCP valve (no FIN, no answer): reports whether and when the relay tells the host side (a fact: P5 saw 9-16 minutes, hence the endpoints' heartbeat; `--frozen-wait 90`, raise to 1200 to measure it); fails only on a close code other than 4008 or on harm to the unrelated pair. A host silent past the 45 s live window, then pinging on the same socket: a guest knocking in between is told `waiting`, and is served within 15 s of the first ping (the relay's own 10 s re-evaluation, since Cloudflare answers pings without waking the slot). |
| `slow-receiver` | no | Phone paused (guest stops reading) and host paused (data socket stops), each twice. Overrun: 3 MiB into the paused receiver, the pause (`--pause 30`, so the object hibernates), then 2 MiB more: the pair must close `4006 backlog`, which it can only do if the receipt counters survived hibernation. Resume: after the pause the receiver reads on, acking per 256 KiB; it must get every byte, the pair stays up, and 3 MiB more pass. An unrelated pair in the same slot is probed before and after only (the slot is idle during the pause, so it can hibernate). |
| `ack-without-reading` | no | Before open mode. Pushes `--mib 2048` at `--rate 6` MiB/s (about 6 minutes) into a guest that never reads and acks what has left the sender's socket less a margin for what is in flight (twice `--rate` times the baseline round trip, at least 1 MiB, at most 3 under the relay's 4 MiB cap; `--ack-margin` sets it, and a longer round trip stops the check as inconclusive: lower `--rate`); a `4006 ack` close is reported as inconclusive (possible ack overshoot), not as a finding. Passes when the lying pair isn't closed, and two unrelated pairs (same object, another slot) answer every probe with a median within 3x their 10 s baseline plus 100 ms. The other half of the pass is the bill, read by hand: the report says `billPending: true` and gives the exact `deploy.sh <env-file> bill <since> <until> <slots>` command, which prints the Durable Objects' duration and WebSocket message counts to set against what that traffic predicts (design §3: nothing beyond messages and duration; anything else blocks open mode). |
| `secret-change` | yes | Deploys owner mode with secret A, puts hosts on a hibernated slot (control + pair), a control-only hibernated slot and a busy slot, then changes the secret to B. Passes when: the front admits B and refuses A (401 `secret`); at the next event (the check knocks as a guest) the hibernated slot's control closes 4003 `secret`, its data socket 4003 `secret` and its guest 4000; the control-only host gets 4003 `secret`; each readmits with B and pairs, and A stays refused; the busy slot is dropped by the reset within 360 s and its host is admitted with B once the object runs the new build (a refusal of the correct B before then is expected and counted). |

Flags: `--hibernate-wait`, `--settle` (60 s after a deploy before sockets are set up), `--deferred-limit`
(360), `--deferred-min` (60), `--forced-limit` (90), `--waiter-wait`, `--event-wait` (120),
`--lost-within`, `--frozen-wait`, `--silent` (50), `--pause`, `--mib`, `--rate`, `--ack-margin`, `--rtt-factor`.

Which checks stand in for which line of the design: deferred and forced deploys, rollback:
`deploy-deferred`, `deploy-forced`, `rollback`; drain per class: `drain`; half-open pairs:
`half-open`; slow receiver across hibernation, each way: `slow-receiver`; secret change on a
hibernated and a busy slot: `secret-change`; the acking receiver: `ack-without-reading`.

## Dry runs, without Cloudflare

`--local` runs against `wrangler dev` (scratch HOME, a free port you choose; the contract suite does
the same) with `--connect 127.0.0.1:<port>`. `scripts/local-deployer.ts` stands in for `deploy.sh`:
it restarts `wrangler dev` for each `up`, `rollback` and `secret`.

```sh
node cloudflare/platform-check/scripts/local-deployer.ts --state <dir> --port <port> up --commit x   # starts it
node cloudflare/platform-check/run.ts half-open,slow-receiver,ack-without-reading --local --mib 200 \
  --origin 'http://{slot}.localhost:<port>' --connect 127.0.0.1:<port>
node cloudflare/platform-check/run.ts drain,secret-change,deploy-forced --local --settle 3 \
  --hibernate-wait 12 --waiter-wait 30 --deferred-min 0 --deferred-limit 20 --forced-limit 30 \
  --origin 'http://{slot}.localhost:<port>' --connect 127.0.0.1:<port> \
  --deployer 'node cloudflare/platform-check/scripts/local-deployer.ts --state <dir> --port <port>'
node cloudflare/platform-check/scripts/local-deployer.ts --state <dir> --port <port> down
```

`half-open`, `slow-receiver` and `ack-without-reading` mean the same locally, except that the
frozen peer and Cloudflare's late disconnect report can't be reproduced (a stalled client isn't a
vanished network). The deploy checks only exercise their mechanics: a `wrangler dev` restart
resets every socket, as a forced deploy does, and has no deferral, no hibernation across a deploy
and no version mix. Under `--local`, expectations about that become notes in the report; what stays
checked is the front's behaviour: the new commit, 4007 for new connections, `/version` and
`/r1/state`, the secret's refusal and readmission, and pairing after the restart.
