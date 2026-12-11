# Shared signed-build vector

Run `node --test loader/test/signed/*.test.mjs` at the repository root. The tests import the
worker's verifier directly and require Node 26. The fixtures can also be fetched by a pinned
commit for the signer and runner checks.

`vector/build.manifest` and `vector/build.statement` contain significant whitespace and a final
newline. `build.sig` is the 64-byte P1363 signature used on the wire. `build.sig.der` is OpenSSL's
DER representation of the same signature. `public-key.json` has the policy's `{id, jwk}` shape.
`expected.json` records the build id and expected worker replies and response headers for two
slot origins. File bytes live under `vector/web/` and logical `index.html` maps to the signed
disk path `index.tunnel.html`.

The private key is deliberately public test material. To regenerate the vector from this key,
run `node loader/test/signed/generate-vector.mjs`. OpenSSL may produce a different valid signature.
Update both signature files together. The test-only `der.mjs` converter checks canonical DER
integers and pads each unsigned component to 32 bytes.

`fixture.mjs` exposes the wire envelope, policy, signed variants and envelopes immediately below
and above the 4 MiB raw-byte bound. Rejections cover changed path, size and disk file, missing or
altered bodies, obsolete viewer frame, changed signature, manifest digest, unsigned release,
revocation, version floor and key selection.
