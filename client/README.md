# @novadeck/link-client

The channel library for the novadeck-link tunnel. A browser reaches a computer through a blind relay
that only forwards end-to-end-encrypted bytes. This library is both ends of that channel:
negotiation, Noise NK, framing, credit, the heartbeat and its proofs, the device key, bootstrap,
and the relay's receipts.

```sh
npm install @novadeck/link-client
```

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

## Licence

GPL-3.0-or-later. The full text is in `LICENSE`, in this package.
