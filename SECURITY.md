# Security

## Reporting a finding

Report it privately: on this repository's **Security** tab, **Report a vulnerability**. If that
isn't offered, open an issue asking for a private contact, with no details in it. Don't put exploit
details, secrets or slot keys in public issues or pull requests.

Say which part it's in (`relay/`, `node/`, `cloudflare/`, `client/`, `loader/` or `PROTOCOL.md`),
what an attacker gains, and how to reproduce it. Say what you saw happen and what you only suspect.

**In scope:** this repository's code and `PROTOCOL.md`, and the relay we run at `novadeck.link`.
Test against a relay of your own (`PROTOCOL.md` §1.17) where you can. On ours, keep to your own
slots and stay under the rate limits. **Not in scope:** Cloudflare's own platform, and Novadeck's
app (report those to Novadeck's own repository).

## What the relay is trusted with

The relay only forwards end-to-end-encrypted bytes (contract 2's Noise NK channel). But the page a
phone runs comes from the relay, so **whoever runs a relay could change that page and see what that
phone sees.** That's the promise Novadeck shows at pairing, and the reason anyone can run their own
relay. Ours is deployed only from this repository's CI, from tagged commits. Findings that need the
operator to serve a modified page are known and accepted. A way to read or change content
**without** serving a modified page is a vulnerability.

| Who | Can | Must not be able to |
| --- | --- | --- |
| The relay operator | see IPs, slots, timing and sizes; drop or delay traffic; serve the phone's page | read or change content without serving a modified page |
| A computer a phone paired with | run anything in its own app on the phone | touch the phone's data for any other computer, or act as that phone toward another computer |
| The network | see TLS to the relay, and the slot in DNS and SNI | anything more |
| A stranger who knows a slot | open guest connections, which wait at the relay and are checked against the knock | make the host do any work; run up costs beyond the rate limits (`PROTOCOL.md` §1.5) |

So these are vulnerabilities, too:
- a guest pairing with a host without its knock;
- a host admitted without the slot key's signature, or without the secret in owner mode;
- a pair token used twice or after it expires;
- one slot's sockets reaching another's;
- a relay that forwards past its cap or rate;
- any way to keep it from enforcing its limits.

`PROTOCOL.md` §1.15 lists the gaps we already know about, and `PRIVACY.md` what anyone can learn
from the relay.

## Running your own relay

- **Keep two headers out of every log:** `Novadeck-Tunnel-Admit` carries the owner-mode secret, and
  `Novadeck-Tunnel-Pair` a live pair token (`PROTOCOL.md` §1.4, §1.7).
- **Keep `ADMIT_SECRET` out of shell history and the repository.** `wrangler secret put` reads it
  from standard input.
- **If the secret leaks, change it** (§1.11). The relay then closes the old hosts `4003 secret`.
  Removing a leaked secret from a file doesn't revoke it.
- **Run the latest commit on `main`.** Only the latest relay version (`r1`, `PROTOCOL.md` §1.16)
  gets fixes.
