# @novadeck/link-client changelog

## Unreleased

- `@novadeck/link-client/peer`: `openPeer` joins a host from Node, for linking one computer to
  another, and `checkPeer` is the host's check of it ([API](API.md#peer-role-novadecklink-clientpeer-node-26)).
  Relays and the wire protocol are unchanged.
- The host tells a bound peer from a phone: it gets no pins, `fencePins` doesn't hold it back, and
  the new `host.closeDevices()` ends every connection but peers'.

## 0.5.0

**Requires a v1 relay.** Remove the `protocol` option from `admissionHeader`.
It always signs format byte `01`. Use `/v1/host` and wait for `admitted` before
serving guests. Set `dataUrl` to the slot's `/v1/data` URL and check `/v1/state`
for status. Guest API 2 and the package exports are unchanged. Each selected
host now reports `relay: "v1"`.

## 0.4.0

**Breaking change for guest applications.** Update the runner to support channel 2
before switching the page to [guest API 2](API.md#pool-guest-api-2). The first
open of a version 1 phone database clears its old pins and device keys. Pair
again with a fresh link. The host API from 0.3.0 is unchanged.

### One phone across machines ([#57](https://github.com/novadeck-org/novadeck-link/pull/57))

- Use `guest.hosts()` and `guest.onHostsChanged()` in place of `guest.hostKey`.
  Choose a pinned machine by `hostId` or let the guest try available machines.
  The guest checks relay capabilities before each new socket and offers only channel 2.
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
