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

## Licence

GPL-3.0-or-later. The full text is in `LICENSE`, in this package.
