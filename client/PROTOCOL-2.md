# Contract 2: the channel (version 1)

Status: **draft 1, 12-07.** Written by the client agent; it fills the "Contract 2" section of
`PROTOCOL.md`. Changes after it's sent go through the lead first. Design and reasons: Novadeck's
`architecture/tunnel-design.md` (§2, §4). The reference implementation is `client/` (TypeScript,
`@noble/curves` and `@noble/ciphers`); its vectors are in `client/test/vectors/channel-v1.json`.

Everything here travels **inside a spliced pair, after `ready`** (contract 1 §1.7): binary messages
the relay forwards as they are. The relay's own text (`ack`, `ping`) is contract 1's, and its
receipts are written per contract 1 §1.7 by both ends.

Numbers are unsigned and **big-endian** unless a row says otherwise. KiB = 1024 bytes. "Guest" is
the phone or browser (Noise initiator); "host" is the runner (Noise responder).

## 2.1 Negotiation (in the clear, before Noise)

Two binary messages, the first two after `ready`:

| Message | From | Bytes |
| --- | --- | --- |
| **offer** | guest | `0x01`, `u8 count` (1–31), then `count` × `u16` channel versions. At most 64 bytes |
| **selection** | host | `0x02`, `u16` version. 3 bytes |

- **The host selects** the highest version in the offer that it speaks and that is at or above its
  own oldest safe version.
- **No overlap:** the host closes with **`4005`** before Noise, reason `update-page` (every offered
  version is below what the host still accepts) or `update-host` (otherwise). No code is spent.
- **The guest refuses** a selection that wasn't in its offer, or is below its own oldest safe
  version: it closes `4005 update-host`.
- A malformed offer or selection: `4006 protocol`.

## 2.2 Prologue and handshake

**Prologue:** five fields, each as `u16 length || bytes`, in this order:

```
"novadeck-tunnel" (15 ASCII bytes) || offer as sent || selection as sent || slot (ASCII) || slot origin (ASCII)
```

Each side builds it from the bytes it actually sent and received, so a changed offer or selection
fails the handshake, **even when the selection agrees** (vector `tampered`). The host takes the
origin from its own setting, never from the relay.

**Handshake:** `Noise_NK_25519_ChaChaPoly_SHA256` (Noise revision 34). The guest knows the host's
static X25519 key from the link (`#t1.<base64url host key>.<code>`).

| # | From | Pattern | Payload | Size |
| --- | --- | --- | --- | --- |
| 1 | guest | `-> e, es` | empty | 48 bytes |
| 2 | host | `<- e, ee` | empty | 48 bytes |

A non-empty payload, a wrong size, or a failed tag closes `4006 handshake`. An X25519 result of all
zeros is refused. The **handshake hash** `h` (32 bytes) after message 2 is what proofs sign. Each
direction's transport cipher starts at nonce 0; nonces never repeat or skip.

**The pin** (guest): a link's host key is a candidate until message 2 is read successfully for this
slot and origin; only then is it pinned. A failed knock (`4002`) or handshake leaves pins unchanged.

## 2.3 Transport messages

**One Noise transport message per WebSocket message,** at most **65,535 bytes** with the 16-byte
tag. Each plaintext is one frame:

| Type | Name | Layout after the type byte | Credit |
| --- | --- | --- | --- |
| `0x01` | **mode** | `u8`: `0x01` wire, `0x02` bootstrap | no |
| `0x02` | **data** | `u8 flags` (bit 0 `more`, bit 1 binary, bit 2 first; others 0); if first: `u32` total length; then the chunk | **yes** |
| `0x03` | **credit** | `u64` cumulative data bytes received (≤ 2⁵³ − 1) | no |
| `0x04` | **keepalive** | nothing, or a 32-byte nonce | no |
| `0x05` | **answer** | nothing, or the 32-byte nonce then a 64-byte signature | no |
| `0x06` | **close** | `u16` code, then the reason: UTF-8, at most 123 bytes | no |

Anything else (unknown type, wrong length, bad flags, invalid UTF-8) closes `4006 protocol`.

**Sealing happens when a frame is written to the socket, never when it's queued,** since Noise
messages must go out in order. Control frames (mode, credit, keepalive, answer, close) are written
at once, whatever the socket's `bufferedAmount`, and may come between the fragments of a data
message.

## 2.4 Mode

The guest's **first frame** names the mode. Anything else first: `4006 protocol`.
- **Host deadlines:** 10 s from `ready` to Noise and the mode; then 10 s to authenticate (a wire
  proof, or bootstrap's `hello` or successful `sign-in`). Missing either: `4008 timeout`.
- `wire`: the wire protocol runs over data messages; its `wire.handshake {token}` carries the proof
  (§2.8). `bootstrap`: §2.10.

## 2.5 Data messages

- **Fragmenting.** A message is sent as one or more data frames. The first carries `first`, the
  message's total length and its kind (text or binary); every fragment but the last carries `more`.
  An empty message is one first fragment with an empty chunk.
- **Reassembly.** In order. A non-first fragment with no message open, a first fragment while one
  is open, a kind that changes, or a total that's exceeded or not reached by the last fragment:
  `4006 protocol`. Text must be valid UTF-8.
- **Limits** (checked on the first fragment): guest → host 256 KiB; host → guest the page's own
  limit (the snapshot size + 8 MiB; the reference uses 40 MiB). Over it: `4006 size`.
- **No progress on receive:** 60 s without a fragment while a message is open: `4008 no-progress`.

## 2.6 Credit: the window

- **Each sender has at most 1 MiB (1,048,576 bytes) of data in flight** per connection, counted in
  WebSocket payload bytes of data frames (header and tag included). Control frames take no credit.
- **The receiver credits only on 256 KiB boundaries:** each time its total of data bytes received
  crosses a multiple of 262,144, it writes a credit frame carrying that total. No timer: an idle
  connection writes no credit. At most 256 KiB stays uncredited, leaving the sender ≥ 768 KiB.
- **A credit frame never passes a due receipt.** A socket's `ack` for the same bytes (contract 1)
  is written first. Since receipts count every binary byte and credit only data, a receiver that
  receipts before handling a message always has.
- **Credit is cumulative and checked:** a value above the bytes sent, or below an earlier one,
  closes `4006 protocol`.
- **Fragment size:** a sender writes a fragment only if its whole size fits the remaining window;
  it cuts fragments to fit. A remainder too small for one byte of chunk (18 bytes or fewer for a
  later fragment, 22 for a first) leaves it blocked.
- **No progress on send:** the deadline starts when queued data can't advance for lack of usable
  credit, resets when credit advances, and disarms when nothing waits. At 60 s: `4008 no-progress`.
- **Local buffer:** each end keeps its socket's `bufferedAmount` under 256 KiB, holding the rest in
  its own queue, and refills when frames arrive as well as on a timer.
- **Pacing (host):** below the relay's `ready` rate and burst (0.9 × each, a token bucket over every
  binary byte it writes).

These are part of channel version 1: **the 20 s beat, the 1 MiB window and the 256 KiB step.**
Changing any makes a new version.

## 2.7 Heartbeat

Driven by the host, on authenticated connections only (after the wire proof, `hello` or `sign-in`).

- **Every 20 s,** on one timer per slot, the host writes a keepalive on every authenticated
  connection, whatever else is moving.
- **Nonces:** every fifth tick, counted from the last nonce sent (from authentication on a new
  connection), the keepalive carries a fresh random 32-byte nonce. One outstanding nonce at a time:
  a fifth tick while one is unanswered sends a plain keepalive, and the next nonce goes on the next
  fifth tick after the answer.
- **The guest answers every keepalive from its message handler:** a plain answer to a plain one;
  to a nonce, the nonce and `ECDSA-P256-SHA256(device key, "again" || nonce || h)` (P1363, 64 bytes).
- **The host's deadlines (its own policy):** the signed answer within 120 s of the nonce being sent
  (other frames don't extend it); 60 s with nothing heard. A bad signature for the outstanding nonce
  closes `4008 proof`; an answer to any other nonce is ignored.
- **The guest's deadline (its own policy):** 50 s with nothing heard. A timer that fires more than
  10 s late first waits 10 s more.
- Any authenticated frame counts as heard. A missed deadline closes **`4008 heartbeat`**.

## 2.8 Device proofs

The device key is ECDSA P-256 (non-extractable in the browser). Its **public key** is the 65-byte
uncompressed SEC1 point; its **id** is base64url of the first 16 bytes of `SHA-256(public key)`
(22 characters). Signatures are P1363 (`r || s`, 64 bytes) over SHA-256; high-S is accepted.

| Signed bytes | When |
| --- | --- |
| `"wire" || h` or `"wire" || h || replaces` | the wire proof; `replaces` is the 32-byte handshake hash of the page's earlier connection |
| `"bootstrap" || h` | `hello` |
| `"sign-in" || h` | `sign-in`, by the new key |
| `"replaces" || new public key || h` | `sign-in`'s `replaces`, by the old key |
| `"again" || nonce || h` | a nonce's answer |

Labels are ASCII with no terminator or length.

**The wire token** (in `wire.handshake {token}`): `k1.<device id>.<base64url signature>` with
`.<base64url replaces>` appended when present. At most 200 characters; strict base64url.

**Per device and slot, at most 4 wire connections.** A token naming `replaces` first closes that
device's connection with that handshake hash (`4008 replaced`), if there is one; a hash the host
doesn't know closes nothing. A fifth is refused **`4001 device-limit`**, never displacing a live one.

## 2.9 Ending

- An end closes with a **close frame** then the WebSocket close, with the same code and reason. A
  receiver prefers the authenticated close frame's code over the socket's.
- The endpoints' own codes and reasons (contract 1 §1.8 form): `4001 device-limit`,
  `4002 revoked` / `4002 signed-out`, `4005 update-page` / `update-host` / `relay-limits`,
  `4006 protocol` / `handshake` / `size` / `budget retry=<s>`, `4008 heartbeat` / `no-progress` /
  `timeout` / `replaced` / `proof`, `1000` (closed on purpose), `1001 off` (the tunnel turned off).
- **The host's budgets:** a connection whose queued + in-flight bytes would pass its limit closes
  `4006 budget retry=5`; past the aggregate (256 MiB), the connection with the most queued bytes
  closes `4006 budget retry=30`.

## 2.10 Bootstrap (mode `bootstrap`)

Request and response, each **one binary data message**: `u32` header length, a UTF-8 JSON header
(at most 64 KiB), then a body (only `page.file`'s answer has one). Every header has a numeric `id`;
an answer carries its request's `id`. Requests may overlap.

| Request (`op`) | Fields | Answer |
| --- | --- | --- |
| `hello` | `device`, `signature` (over `"bootstrap" || h`) | `{ok: true}` · `{refused: "unknown"}` · `{refused: "refused", words}` · `{refused: "bad-proof"}` |
| `sign-in` | `code`, `name`, `publicKey` (base64url, 65 bytes), `signature` (over `"sign-in" || h`), optional `replaces {device, signature}` | `{ok: true, device}` · `{refused: "bad-proof" \| "known-key" \| "code"}` · `{refused: "refused", words}` |
| `page.manifest` | — | `{ok: true, manifest}` |
| `page.file` | `path` | `{ok: true, size}` + the file's bytes as the body · `{refused: "not-found"}` |
| `sign-out` | — | `{ok: true}`, then the connection closes `4002 signed-out` |

- **Sign-in checks, in order:** the proof (`bad-proof`); the key: a row whose full stored key matches,
  revoked or not (`known-key`); the code: spent, expired, cleared or unknown (`code`). `replaces`
  retires an earlier device of this browser: unrevoked, no `via`, on this slot's origin.
- **Binding:** only a connection bound to a device, by `hello` or a successful `sign-in`, may call
  `page.manifest`, `page.file` or `sign-out` (else `{refused: "unbound"}`). A second `hello` or
  `sign-in` on a bound connection: `{refused: "bound"}`. Revoking the device ends the connection.
- Unknown `op`: `{refused: "unknown-op"}`. A handler failure: `{refused: "error"}`.

**A lost sign-in answer** (the guest's side, design §2): with the pending key and the same code,
the guest (1) sends `hello`; signed in, done; `refused`, it drops the key. (2) `unknown`: it redeems
once more with the same key. (3) `known-key`: back to 1, once; still not signed in, it asks for a
fresh code. (4) `code`: it drops the key and asks for a fresh code, with a fresh key.

## 2.11 Departures from the design

- **The lost-answer step 1 uses `hello`, not a wire connection** (agreed 12-07): the library can't
  read the runner's `wire.handshake` answer, and `hello` goes through the same `verify`.
- **A `ready` the host refuses** (contract 1 draft 2): `4005 relay-limits`, which the page shows as
  a relay problem, not an update.

## 2.12 Vectors

`client/test/vectors/channel-v1.json`: fixed X25519 keys and ephemerals; two cases (offer, selection,
prologue, both handshake messages, `h`, sealed first frames each way); the tampered offer that must
fail; and the bytes each proof signs. Checked by the reference implementation and, independently,
by Python `noiseprotocol` (`client/test/interop/noise_vectors.py`).
