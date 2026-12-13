# Security

## Reporting a finding

Report it privately: on this repository's **Security** tab, **Report a vulnerability**, once the
repository is public. Until then, or if that form isn't offered, open an issue on Novadeck's public
repository (`novadeck-org/novadeck`) asking for a private contact, with no details in it. Don't put
exploit details, secrets or slot keys in public issues or pull requests.

Say which part it's in (`relay/`, `node/`, `cloudflare/`, `client/`, `loader/` or `PROTOCOL.md`),
what an attacker gains, and how to reproduce it. Say what you saw happen and what you only suspect.

**In scope:** this repository's code and `PROTOCOL.md`, and the relay we run at `novadeck.link`.
Test against a relay of your own (`PROTOCOL.md`, "Running your own relay") where you can. On ours, keep to your own
slots and stay under the rate limits. **Not in scope:** Cloudflare's own platform, and Novadeck's
app (report those to Novadeck's own repository).

## What the relay is trusted with

The relay only forwards end-to-end-encrypted bytes (contract 2's Noise NK channel). But the page a
phone runs comes from the relay, so **whoever runs a relay could change that page and use that
phone's access to its computer, terminals included.** That's the promise Novadeck shows at pairing,
and the reason anyone can run their own relay. Ours runs this repository's code and is deployed only
on the owner's go; deploys run in this repository's CI, by hand, from commits on `main`, each
held for the owner's approval. Findings that need the operator to serve a modified page are known and
accepted. A way to read or change content **without** serving a modified page is a vulnerability.

| Who | Can | Must not be able to |
| --- | --- | --- |
| The relay operator | see IPs, slots, knocks, ordered guest offers, timing and sizes; drop or delay traffic; serve the phone's page, and so use that phone's access to its computer, terminals included, or change its pairing | read or change content without serving a modified page |
| A computer a phone paired with | run anything in its own app on the phone | touch the phone's data for any other computer, or act as that phone toward another computer |
| A bug or XSS in a computer's build | everything that device can do on that computer, terminals included: an endpoint compromise of that computer | copy the device key off the phone through the browser's API; keep a tunnel connection alive once nothing in the browser can use the key |
| The network | see TLS to the relay, and the slot in DNS and SNI | anything more |
| Anyone who has seen the host key: an old pairing link or QR code, a revoked or lost phone, a relay this computer used | knock and finish Noise until "Forget every phone" changes the key; then, per connection, one `hello` or `sign-in` attempt (at most two signature checks and two lookups by the computer) before it's closed, within 5 s to the mode and 5 s more to the proof; hold at most 8 connections at the host that haven't authenticated (dialing ones included), each new one closing the oldest; and, like any knock holder, keep phones out by keeping the relay's guest pool and pairs full (§1.5), until "Forget every phone": a phone then has about 2 s from its `open` (8 opens at the relay's 4 a second) to authenticate | sign in without a code, or reach a device's sessions without its key; make the host check more than two signatures, or ask the computer more than twice, per connection |
| A stranger who knows a slot | learn when any host in the slot is online (`PRIVACY.md`); open guest connections, which wait at the relay and are checked against the knock, and so, while the host is offline, push out guests waiting for it (the guest pool, `PROTOCOL.md` §1.5) | make the host do any work; stop a guest from pairing while the host is online; run up costs beyond the per-IP and per-slot limits (§1.3, §1.5) |

So these are vulnerabilities, too:
- a guest pairing with a host without its knock;
- a host admitted without the slot key's signature, or without the secret in owner mode;
- a pair token used twice or after it expires;
- a guest reaching a different slot or a knock it did not offer;
- a relay that forwards past its cap or rate;
- any way to keep it from enforcing its limits.

`PROTOCOL.md` §1.15 lists the gaps we already know about, and `PRIVACY.md` what anyone can learn
from the relay.

One origin serves the machines in a pool. See `PRIVACY.md` for what the relay sees.

The phone shell trusts the pool's live main frame to report a move or
revocation. The guest sends that report only after the pinned host
authenticates it and the active device key has been removed. The shell
cannot independently verify what a modified page claims. A page can ask
native to show Unpair. Only native confirmation opens the dedicated view
that authorizes the loader's sign-out flow. See [the phone messages](loader/README.md#pair-and-unpair-in-the-phone-app).

## Running your own relay

- **Keep two headers out of every log:** `Novadeck-Tunnel-Admit` carries the owner-mode secret, and
  `Novadeck-Tunnel-Pair` a live pair token (`PROTOCOL.md` §1.4, §1.7).
- **Keep `ADMIT_SECRET` out of shell history and the repository.** `wrangler secret put` reads it
  from standard input.
- **If the secret leaks, change it** (`PROTOCOL.md` §1.11): on Node, restart with the new one; on
  Cloudflare, `wrangler secret put` reaches a busy slot within about 5 minutes, unless the update is
  forced. The relay then closes hosts admitted under the old one `4003 secret`. Removing a leaked
  secret from a file doesn't revoke it.
- **After a suspected compromise of a computer, on a single-layout relay,
  give the relay a new hostname.** Every computer it serves shares one origin on a phone. The
  loader clears the origin when the relay names a slot the phone holds no pin for, as after "Forget
  every phone", but a tab still running the old computer's build can write that origin's storage,
  and so keep its build there past the cleanup, even once the tab closes. No answer from the relay
  ended such a tab in our tests: `Clear-Site-Data: "executionContexts"` is the one meant to, and
  Playwright's Chromium, Firefox and WebKit builds on Linux ignored it (12-09, the probe in closed
  #38), so the old tab kept running and wrote its storage again within seconds. The loader can't
  tell such a tab is there either: Novadeck's client lets go of its database as soon as another tab
  deletes it, so the cleanup goes through while the old tab runs on. (The loader asks the person to
  close Novadeck's other tabs only when a tab won't let go of one of the origin's databases.) A
  wildcard relay puts each new slot on a new origin.
- **Keep your relay current with `main`:** fixes land there, not on older commits, and Novadeck
  speaks only the current and the previous relay protocol version.
