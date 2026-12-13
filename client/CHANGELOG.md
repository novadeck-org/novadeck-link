# @novadeck/link-client changelog

## 0.4.0

**Breaking change for guest applications.** Update the runner to support channel 2
before switching the page to [guest API 2](API.md#pool-guest-api-2). The first
open of a version 1 phone database clears its old pins and device keys. Pair
again with a fresh link. The host API from 0.3.0 is unchanged.

### One phone across machines ([#57](https://github.com/novadeck-org/novadeck-link/pull/57))

- Use `guest.hosts()` and `guest.onHostsChanged()` in place of `guest.hostKey`.
  Choose a pinned machine by `hostId` or let the guest try available machines.
  The guest discovers r1 or r2 before each new socket and offers only channel 2
  on either route.
- After a successful wire handshake, await `connection.acceptWire()` with the
  connection's channel and the accepted device and server identities. The guest
  checks them before saving the initial pins. When you supply `onManifest`,
  each new build source must pass that check before the guest requests files.
- Pairing codes and pending attempts stay with their issuing machine. A refusal
  from a machine that does not know the phone leaves the key intact. Use
  `guest.pendingAttempt()` and `guest.warning()` to handle interrupted pairing
  and unconfirmed sign-out.

### Native pairing and machine names ([#58](https://github.com/novadeck-org/novadeck-link/pull/58))

- Call `requestPair()` and `requestUnpair()` from the page. A `true` result
  hands the action to the phone shell, which confirms unpairing. The guest
  reports a verified move or revocation only after local retirement is safe
  for the whole origin.
- Pass the accepted `server.name` to `acceptWire`. Only the corresponding
  entry in `guest.hosts()` gets that display name. A later wire admission
  without a valid name clears the old one.
