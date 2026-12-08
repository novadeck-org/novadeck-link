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

The full interface is in [API.md](API.md), which ships with the package. The wire contract it
implements (contract 2) is in the repository's `PROTOCOL.md`.

ES modules only, with TypeScript types. The only dependencies are `@noble/ciphers`,
`@noble/curves` and `@noble/hashes`, pinned to exact versions.

## Licence

GPL-3.0-or-later. The full text is in [LICENSE](LICENSE).
