# @novadeck/link-client

The channel library for the novadeck-link tunnel. A browser reaches a computer through a blind relay
that only forwards end-to-end-encrypted bytes. This library is both ends of that channel:
negotiation, Noise NK, framing, credit, the heartbeat and its proofs, the device key, bootstrap,
and the relay's receipts.

It ships as a GitHub Release asset, not on npm. Each `client-v<version>` release of
novadeck-link carries `novadeck-link-client-<version>.tgz`, the tarball its tests ran on, and a
`SHA256SUMS` file. Download both, check the tarball, and install it by its path:

```sh
gh release download client-v<version> -R novadeck-org/novadeck-link
sha256sum --check SHA256SUMS          # macOS: shasum -a 256 --check SHA256SUMS
npm install ./novadeck-link-client-<version>.tgz
```

The package keeps its name, `@novadeck/link-client`, so imports are the same. Releases made once the
repository is public also have a build provenance attestation (earlier ones don't):
`gh attestation verify novadeck-link-client-<version>.tgz --repo novadeck-org/novadeck-link`.

| Entry | Runs in | For |
| --- | --- | --- |
| `@novadeck/link-client/host` | Node 26 | the computer: keys, admission, and every data socket after the relay's `open` |
| `@novadeck/link-client/guest` | browsers (bundle it) | the page: pairing, sign-in, wire connections, bootstrap |
| `@novadeck/link-client` | both | constants, close codes and their advice, byte helpers |

The full interface is in `API.md`, which ships in this package (`node_modules/@novadeck/link-client/API.md`).
The wire contract it implements (contract 2) is `PROTOCOL.md` in the novadeck-link repository.

ES modules only. The types need TypeScript 5.7 or later (they use `Uint8Array<ArrayBuffer>`). The
only dependencies are `@noble/ciphers`, `@noble/curves` and `@noble/hashes`, pinned to exact
versions.

## Shared origin and machine pins

Pair only machines you trust to run code for the whole pool. The pool uses one
browser origin so a phone can keep its device key, pins, service worker and
verified app cache when a different machine answers. A machine that has enrolled
the phone can then serve the app while the original computer is offline.

The phone still authenticates each connection separately. The first link supplies
one candidate X25519 public key. Noise proves the responder holds its private key
before the phone spends a code. A pinned machine can introduce another machine
over an authenticated channel after device admission. A relay can select a route,
but a relay reply, machine name or new QR code cannot replace an existing pin.
On a wire connection the phone also checks the accepted device and server UUID
against that connection before it saves any new pins.

These checks authenticate the machine at the other end of the channel. They
cannot isolate JavaScript running at the same origin. App code can access shared
storage and ask the browser to sign with a non-extractable key. Trust the operator
serving the loader, client and worker, and choose a build policy you trust.
Under `any`, every machine permitted to supply a build can supply the code that
runs on this phone. A release policy limits builds to those the worker verifies.
Use separate origins for machines that should not share that trust.

A removal takes effect on an updated phone once a surviving machine delivers
it. The phone closes affected sessions, stops sending new proofs to the removed
key and remembers the removal for this slot. A removal cannot retract sent
bytes, stop old software or undo earlier introductions. End old sessions at
cutover. If a machine is stolen, remove it, rotate the owner admission secret
where applicable, choose **Forget every phone** and pair again on a fresh slot.

## Licence

GPL-3.0-or-later. The full text is in `LICENSE`, in this package.
