# novadeck-link protocols

Two contracts, each with its own owner:

- **Contract 1, the relay protocol (`r1`):** what a relay does, and what a host and a guest send to
  it and get from it. Both relay builds (`node/`, `cloudflare/`) implement it, and
  `contract-tests/` checks them against it.
- **Contract 2, the channel:** everything the two endpoints say to each other through the relay,
  after `ready`. The relay never reads it.

Design and reasons: Novadeck's `architecture/tunnel-design.md` (§1, §3, §8). This file is the
contract: where they differ, this file wins, and the design is fixed to match.

---

# Contract 1: the relay protocol (`r1`)

Status: **draft 1, 12-07.** Changes after it's sent to the client and host agents go through the
lead first.

## 1.1 Words

| Word | Meaning |
| --- | --- |
| **host** | a Novadeck runner, reaching the relay as a Node client (so it can set headers) |
| **guest** | a phone or browser page, reaching the relay as a browser WebSocket |
| **slot** | one computer's place on the relay: 26 characters, `[a-z2-7]` |
| **control socket** | the host's one long-lived socket per slot, `/r1/host` |
| **guest socket** | one per phone connection, `/r1/guest` |
| **data socket** | one per guest, dialled by the host on an `open`, `/r1/data` |
| **pair** | a guest socket spliced to a data socket |
| **splice** | the moment a pair is made; after it the relay forwards binary as is |

Numbers: `u8`, `u16`, `u32` are unsigned, **big-endian**. `base64url` is RFC 4648 §5 **without
padding**. `SHA-256`, `Ed25519` (RFC 8032, pure), `X25519` as usual. Text is UTF-8. KiB = 1024 bytes,
MiB = 1024 KiB.

## 1.2 Slots, hostnames and origins

**The slot** is computed from the host's slot key (Ed25519, 32-byte raw public key):

```
slot = lowercase(base32(SHA-256(slot public key)))[0..26]
```

`base32` is RFC 4648 §6 (alphabet `A-Z2-7`), no padding; the first 26 characters are kept (130 bits).

**The knock** is computed from the host key (X25519, 32-byte raw public key):

```
knock = SHA-256("novadeck-tunnel knock" || host public key)        32 bytes
```

(`"novadeck-tunnel knock"` is the 21 ASCII bytes, no terminator.) The host presents it at
admission; the guest computes it from the link's host key and sends it first. The relay only
compares the two.

**Two origin layouts**, set by the relay's `DOMAIN` setting (§1.12):

| Layout | When | A slot's origin | The relay answers on |
| --- | --- | --- | --- |
| **wildcard** | `DOMAIN` set, e.g. `novadeck.link` | `https://<slot>.<DOMAIN>` | hostnames `<slot>.<DOMAIN>` whose first label is slot-shaped (exactly 26 of `[a-z2-7]`); every other hostname gets `404 not-a-slot` |
| **single** | `DOMAIN` unset (owner mode only) | the relay's own origin (`ORIGIN` setting, else `https://` + the request's host) | its one hostname; it serves the one slot it's **bound** to (§1.9) |

An origin is written as `https://` + lowercase host, with no port when it's 443 and no trailing
slash. It's the exact string the admission signature binds (§1.4) and the channel's prologue uses.

## 1.3 Paths

Every path below is on a slot's origin (wildcard) or the relay's origin (single).

| Path | Method | Who | What |
| --- | --- | --- | --- |
| `/version` | GET | loader, service worker, host | the relay's facts (§1.10). In single layout it reads the binding |
| `/r1/state` | GET | host | commit, drained, configured (§1.10). Never wakes a slot |
| `/r1/host` | GET + Upgrade | host | the control socket; admission in the upgrade (§1.4) |
| `/r1/guest` | GET + Upgrade | guest | a guest socket (§1.6) |
| `/r1/data` | GET + Upgrade | host | a data socket, claiming a pair token (§1.7) |
| `/`, `/client.js`, `/sw.js`, `/loader/*` | GET | browser | the loader's files, as the loader package lists them, with the headers it lists (contract 3). Not part of contract 1 beyond being served on every slot origin, configured or not |

Anything else: `404 not-found`. A non-upgrade request to an upgrade path: `426 upgrade`.

**Every HTTP answer** (refusals and JSON alike) carries:
- `Date`;
- `Novadeck-Tunnel-Time: <relay time, ms since the Unix epoch, decimal>`;
- `Cache-Control: no-store` (except the loader's files, which carry their own).

**A refusal** is an HTTP status with `Content-Type: text/plain`, a body that is exactly the reason
word, and the same word in `Novadeck-Tunnel-Reason`. A browser sees a refused upgrade only as a
failed handshake, so the relay never refuses a **guest** upgrade for a reason the phone must show:
it accepts it and closes it with a code (§1.8).

## 1.4 Admission: the host's control socket, `/r1/host`

The host sends one request header, **`Novadeck-Tunnel-Admit: <base64url>`**, at most **1024
characters**. The relay decides before accepting the socket: it either accepts it as `admitted`, or
refuses the upgrade. A control socket is never held open undecided.

### Byte layout (format 1)

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 1 | `format` = `0x01` |
| 1 | 1 | `flags`: bit 0 = rebind present; other bits must be 0 |
| 2 | 32 | slot public key (Ed25519, raw) |
| 34 | 4 | `minute`: u32, `floor(unix ms / 60000)` by the relay's clock, as the host corrects it |
| 38 | 16 | nonce, random per admission |
| 54 | 16 | instance id, random **per runner run** (so a copied store gets its own) |
| 70 | 32 | knock (§1.2) |
| 102 | 1 + n | **only if rebind:** `u8 n` (0 or 26), then the expected slot as `n` ASCII bytes; `n = 0` means "expected: no binding" |
| S | 64 | Ed25519 signature by the slot key (below) |
| S + 64 | 2 + m | `u16 m`, then `m` bytes of admission secret; `m = 0` when sending none |

`S` is 102 without a rebind, 103 + n with one. Nothing may follow the secret: trailing bytes are
`malformed`. The rebind's new slot is always the slot this header admits; it isn't sent.

**The signature** covers:

```
"novadeck-tunnel admit"  ||  u16 len(origin)  ||  origin  ||  header bytes [0, S)
```

(`"novadeck-tunnel admit"` is 21 ASCII bytes; `origin` is the slot's origin, §1.2, ASCII.) The
secret is outside the signature and is checked separately.

Size: the largest header (rebind with 26, a 256-byte secret) is 129 + 64 + 2 + 256 = 451 bytes =
602 base64url characters.

### The relay's checks, in order

| # | Check | Refusal |
| --- | --- | --- |
| 1 | the relay is configured (§1.12) | `503 unconfigured` |
| 2 | the header is present, ≤ 1024 characters, decodes, and parses exactly | `400 malformed` |
| 3 | wildcard: the key's slot equals the hostname's slot | `400 slot` |
| 4 | `|minute − relay minute| ≤ 1` | `401 clock` (the host reads `Novadeck-Tunnel-Time`, corrects its offset, retries once) |
| 5 | the signature verifies | `401 signature` |
| 6 | owner mode: the secret equals `ADMIT_SECRET` (constant-time) | `401 secret` |
| 7 | the nonce hasn't been seen for this slot; it's remembered until its minute can no longer pass check 4 (≤ 3 minutes). Memory only: lost on hibernation or restart | `409 replay` |
| 8 | single layout: the binding (§1.9) admits this slot, applying the rebind if asked | `403 not-this-relay` / `409 conflict` |
| 9 | per-IP rate (Node; a Cloudflare rule on ours) | `429 rate` |

Open mode ignores any secret sent. Wildcard layout ignores the rebind (there is no binding).

**On pass** the socket is accepted in state `admitted`, and only then installed:
- **Same instance id** as the current control socket: the older one is closed with `1000
  superseded`.
- **Different instance id:** the older one is closed with **`4004 replaced`** (that host backs off
  for an hour and says so).
- In owner mode the socket's attachment keeps `SHA-256(secret)`, and each of its data sockets copies
  it (§1.11).
- Waiting guests are then checked against the new knock (§1.6).

Every refusal leaves the current control socket, its reservations and its pairs untouched (a
`conflict` included).

### Control socket messages (text only; binary closes it with `4006 binary`)

| Direction | Message | Meaning |
| --- | --- | --- |
| host → relay | `ping` | liveness, every **30 s**. Answered `pong` (on Cloudflare by auto-response, without waking the slot) |
| relay → host | `open <token>` | a checked guest's turn: dial `/r1/data` with `<token>` within 10 s, or answer `busy` |
| host → relay | `busy <token>` | the host won't take this guest: the guest is closed `4001 busy` and the reservation is freed |
| relay → host | `pong` | answer to `ping` |

`<token>` is 32 random bytes, base64url (43 characters). It's single-use, bound to this control
socket and one guest, and dies after 10 s, on splice, on `busy`, or when this control socket goes.

Unknown text from the host is ignored (room for additive messages). A message over 256 bytes closes
the socket with `4006 size`.

**Liveness.** The relay keeps the time of the last `ping` (its admission time until the first).
- **Live:** last ping ≤ 45 s ago. A guest arriving otherwise waits as if the host were offline.
- **Dead:** last ping > 60 s ago (two intervals). The relay closes it with `4008 heartbeat` at its
  next event or alarm.
- A missed or refused dial never drops the control socket.
- **When the control socket goes** (closed, dead, replaced), every `checked` or `pairing` guest goes
  back to `waiting` (and is sent `waiting`), and every reservation is voided.

## 1.5 Limits

Defaults; a relay may set its own (§1.12) and publishes them (§1.10, and the host's `ready`).

| Limit | Default | Over it |
| --- | --- | --- |
| guest pool per slot (sockets before their knock + `waiting` + `checked` + `pairing`) | 24 | the oldest **unchecked** guest (no knock yet, or `waiting`) is closed `4000 evicted`; if none is unchecked, the newcomer is closed `4001 full` |
| `waiting` guests per slot | 16 | the oldest `waiting` guest is closed `4000 evicted` |
| first frame (knock) deadline | 5 s | `4006 knock retry=1` |
| `waiting` deadline | 10 min from arrival | `4000 offline` |
| data reservations per slot | 8 | the guest whose turn comes waits for the next turn |
| reservation deadline (`pairing`) | 10 s | guest closed `4001 timeout`, token void |
| `open` rate per slot | 4 per second, burst 8 | the queue moves at this rate |
| spliced pairs per slot (reservations count) | 16 | the guest whose turn comes is closed `4001 pairs` |
| per pair, per direction: token bucket | rate 8 MiB/s, burst 4 MiB | pair closed `4006 rate retry=10` |
| unacked bytes per receiving socket (the **cap**) | 4 MiB; floor 2.5 MiB | pair closed `4006 backlog retry=5` |
| message size before the splice (text) | 256 bytes | `4006 size` |
| message size after the splice (binary) | 65,535 bytes | pair closed `4006 size` |
| per IP, upgrades under `/r1/` (Node) | 50 per 10 s | `429 rate` |

The token bucket: each direction of a pair starts full at `burst` bytes, refills at `rate` bytes
per second up to `burst`, and each forwarded message takes its length. A message that would take it
below zero closes the pair. So any interval `t` carries at most `burst + rate × t`.

The cap's floor is `2 × (1 MiB window + 256 KiB receipt step)` (design §3). A relay configured below
it is `unconfigured`.

## 1.6 The guest, `/r1/guest`

No request headers beyond a browser's. On drain or an unconfigured relay the upgrade is accepted and
closed at once (`4007 drained`, `4003 unconfigured`). Otherwise it's accepted and takes a seat in
the guest pool (§1.5).

**Its first message is the knock,** text, within 5 s:

```
knock <base64url of the 32-byte knock>            (49 characters)
```

Anything else first closes it `4006 knock`.

**Then:**

| State | Leaves when |
| --- | --- |
| `waiting` (host offline or not live; the relay sends text `waiting`) | the host is admitted or proves live → checked; deadline → `4000 offline`; evicted → `4000 evicted` |
| `checked` (knock matched the control socket's) | its turn at the `open` rate with a free reservation → `pairing`; at 16 pairs → `4001 pairs` |
| `pairing` (`open` sent to the host) | the data socket claims the token → `spliced` (sent `ready`); `busy` → `4001 busy`; 10 s → `4001 timeout`; control socket gone → `waiting` |
| `spliced` | §1.7 |

A knock that doesn't match the live host's: **`4002 unknown-phone`**. Checked at once when the host
is live, else when it's next admitted or seen live.

**Relay → guest text before the splice:** `waiting`, `ready`, `pong`. Guests must ignore any other
text before `ready` (room for additive messages), and must accept `ready` followed by a space and
parameters, which they may ignore.

**Guest → relay before the splice:** only `knock` (first) and `ping` (answered `pong`). Other text is
ignored; binary closes it `4006 early`. A guest that closes before `ready` frees its seat and voids
any reservation: a late dial for it is refused.

## 1.7 Pairing and the splice, `/r1/data`

The host dials `/r1/data` with **`Novadeck-Tunnel-Pair: <token>`** (never in the URL). The upgrade
claims the token's live reservation in one step, before the socket is accepted:
- **No live reservation** (unknown, used, expired, voided, guest gone): `404 reservation`. Other
  reservations are untouched.
- **Drained / unconfigured:** accepted and closed `4007 drained` / refused `503 unconfigured`.
- **Claimed:** the relay accepts the socket, maps the two to each other, then sends, in this order:
  1. to the guest: `ready`
  2. to the data socket: `ready rate=<bytes/s> burst=<bytes> cap=<bytes>`

  and starts forwarding. Nothing forwarded reaches either socket before its `ready`. Parameters are
  `key=value`, decimal, space-separated; endpoints ignore keys they don't know. If `/version`
  differs, `ready` wins. **The host refuses a relay whose `cap` is under 2.5 MiB**.

**After `ready`:**
- **Binary** is forwarded to the other socket as is: the same bytes, one message for one message,
  in order. The relay never parses it. (Contract 2 sends the two negotiation messages, ≤ 64 bytes
  each, then one Noise message per WebSocket message, ≤ 65,535 bytes.)
- **Text** is only between a socket and the relay, and never forwarded. Exactly two are allowed:
  - `ping` → the relay answers `pong`. Nothing else: no counters, no deadlines.
  - `ack <n>` → a delivery receipt (below).

  Any other text closes the pair `4006 text`.

### Delivery receipts (`ack`)

Each socket of a pair counts the binary payload bytes it has received from the relay on this pair
(every binary message, negotiation and Noise overhead included; text not counted).

- **When:** a socket sends `ack <n>`, `n` its running total, each time its total **crosses a 256 KiB
  boundary** (it may send one at most once per crossing). A smaller tail stays unacked.
- **Format:** `n` is decimal ASCII, 1 to 15 digits, no leading zero, no sign, no spaces besides the
  one after `ack`.
- **Order:** a due `ack` is written before anything else on that socket, credit frames included.
- **The relay keeps,** per socket, `forwarded` (binary bytes it sent to that socket) and `acked`
  (its last good `n`), in the socket's attachment.

The pair is closed **`4006 ack`** on a bad receipt:
- malformed;
- `n > forwarded`;
- `n < acked + 65536` (decreasing, equal, or too close: this bounds receipt rate with no clock).

The pair is closed **`4006 backlog retry=5`** when forwarding a message of `s` bytes to a socket
would make `forwarded + s − acked > cap`: checked **before** forwarding, so the message isn't sent.
The Node build also closes a pair with `4006 backlog` when a socket's `bufferedAmount` passes the
cap.

A receipt never grants credit (contract 2 has its own).

### Ending a pair

When one socket of a pair closes, the relay closes the other:

| Close seen | Passed to the other side as |
| --- | --- |
| 1000, 1001, 4000–4999 | the same code, with the reason cut to 123 bytes (on a UTF-8 boundary) |
| anything else, 1005, 1006, 1015, an error, a lost transport | `4008 lost` |

A close the relay makes itself (`4006 …`, `4007`, a changed secret) goes to both sides as stated
there.

**So a code on a pair says nothing about the relay.** 4003, 4004 and 4007 are relay-wide facts only
on the control socket, in an HTTP refusal, or from `/r1/state`; on a pair the far side may have sent
them. A host that sees one on a pair checks `/r1/state`.

**A reset** (a Cloudflare deploy or forced update) drops every socket of a slot at once with 1006
and no close frame: nothing crosses. Both ends treat 1006 like `4008 lost`. Each role reconnects its
own way: the control socket readmits; the guest knocks again; the data side waits for a new `open`.
Each waits a random 0.5–3 s first. A socket that never opened follows normal backoff.

## 1.8 Close codes

| Code | Name | Reasons the relay sends | Meaning |
| --- | --- | --- | --- |
| 4000 | `offline` | `offline`, `evicted` | the computer isn't here (or the seat was given away); retry |
| 4001 | `busy` | `busy`, `timeout`, `pairs`, `full` | the computer or slot is at its limit; retry with backoff |
| 4002 | `unknown-phone` | `unknown-phone` | the knock doesn't match this computer; scan again |
| 4003 | `not-this-relay` | `not-this-relay`, `secret`, `unconfigured`, `rebound` | the slot isn't admitted or bound here; `secret`: the owner's secret changed; `unconfigured`: the relay isn't set up; `rebound`: the binding moved to another slot |
| 4004 | `replaced` | `replaced` | another instance took the slot (control socket only) |
| 4005 | `update` | (endpoints only) | versions don't overlap |
| 4006 | `limit` | `rate`, `backlog`, `ack`, `text`, `size`, `binary`, `knock`, `early`, each with `retry=<s>` where a retry makes sense | a capacity or traffic limit was hit |
| 4007 | `drained` | `drained` | the operator is shedding traffic |
| 4008 | `lost` | `lost`, `heartbeat` | the other side dropped without a close, or a socket missed its heartbeat; retry |

**Reason format:** space-separated words, the first a detail word from the column above, then
optional `key=value` (only `retry=<seconds>` today). At most 123 bytes. Endpoints decide on the
code, and use the reason only for words and `retry`. Endpoints may send their own reasons with these
codes (the host's `4006 … retry=…`, the channel's `4008 heartbeat`).

`1000 superseded` closes a control socket replaced by its own instance.

## 1.9 Single layout: the binding (owner mode)

The relay stores **one bound slot** (or none).

- **Admission without a rebind:** no binding → this slot becomes bound; bound to this slot → pass;
  bound to another → `403 not-this-relay`.
- **Admission with `rebind {expected}`**, a compare-and-set, decided before any socket is installed
  or replaced:

  | Current binding | Result |
  | --- | --- |
  | already this slot | pass (an idempotent retry) |
  | equals `expected` (`n = 0`: no binding) | moves to this slot, in one step, then pass |
  | anything else | `409 conflict`, nothing changed |

- **When the binding moves,** every socket of the old slot is closed **`4003 rebound`** (control,
  guests, pairs: both sides).
- `/version` carries the bound slot (`slot`, or `null`). A new install with no earlier slot sends the
  current binding as `expected`.
- Guests on a single-layout relay belong to the bound slot. With no binding they wait (§1.6) and see
  `4000 offline` at the deadline.

Open mode is never single layout (§1.12).

## 1.10 `/version` and `/r1/state`

`GET /version` → `200`, `application/json`:

```json
{
  "relay": "novadeck-link",
  "commit": "<build commit, or \"dev\">",
  "protocols": ["r1"],
  "channels": [1],
  "mode": "open",
  "layout": "wildcard",
  "rate": 8388608,
  "burst": 4194304,
  "cap": 4194304,
  "drained": false,
  "configured": true,
  "time": 1765123456789,
  "slot": null
}
```

- `channels`: the channel versions the served loader speaks (from the loader package).
- `mode`: `open` or `owner` (`owner` when the setting is missing; the setting's raw value is never
  echoed, so an unknown mode shows `owner` with `configured: false`).
- `layout`: `wildcard` or `single`.
- `slot`: in single layout, the bound slot or `null`; in wildcard, always `null`.
- `time`: the relay's clock, ms.
- Readers ignore fields they don't know.

`GET /r1/state` → `200`, `application/json`, answered by the front from its settings, never waking a
slot:

```json
{ "commit": "…", "drained": false, "configured": true, "time": 1765123456789 }
```

Both answer when unconfigured or drained.

## 1.11 Owner mode, a changed secret, drain

**Drained** (`DRAIN=1`): every upgrade (`/r1/host`, `/r1/guest`, `/r1/data`) is accepted and closed
at once **`4007 drained`**, before any other check. `/version`, `/r1/state` and the loader's files
answer, with `drained: true`. Existing sockets are closed `4007 drained` at the slot's next event or
alarm on a drained build (a spliced pair: both sides; waiting, checked and pairing guests: 4007, not
4000). Drain takes precedence over ordinary pairing and expiry.

**A changed secret** (owner mode). Each control and data socket keeps `SHA-256(secret)` it was
admitted under. Once per wake, at the slot's first event, a socket whose hash isn't the current
secret's, or that has none in owner mode (a switch from open), is closed:
- a control socket: **`4003 secret`**;
- a pair: the host's data socket `4003 secret`, the guest `4000 offline`.

**Unconfigured** (§1.12): host admission `503 unconfigured`; a guest upgrade accepted and closed
`4003 unconfigured`; a data upgrade `503 unconfigured`; `/version`, `/r1/state` and the loader's
files answer with `configured: false`; everything else `503 unconfigured`.

## 1.12 Settings

The same names in both builds (Worker vars and secrets; environment variables for Node).

| Setting | Values | Default | Notes |
| --- | --- | --- | --- |
| `MODE` | `open`, `owner` | `owner` | anything else: unconfigured |
| `ADMIT_SECRET` | 32–256 bytes | none | owner mode needs it; shorter, longer or missing: unconfigured. Ignored in open mode |
| `DOMAIN` | e.g. `novadeck.link` | none | set: wildcard layout. Unset: single layout, which needs owner mode (open + single: unconfigured) |
| `ORIGIN` | `https://host` | `https://` + request host | single layout's origin; set it behind a proxy |
| `DRAIN` | `1` or not | not | |
| `RATE`, `BURST`, `CAP` | bytes | 8 MiB/s, 4 MiB, 4 MiB | `CAP` under 2.5 MiB: unconfigured |
| `COMMIT` | text | `dev` | set by CI |
| `PORT`, `TRUST_PROXY` | Node only | 8787, off | `TRUST_PROXY=1` takes the client IP from `X-Forwarded-For`'s last hop and the host from `X-Forwarded-Host` |

Self-hosters behind a proxy keep `Novadeck-Tunnel-Admit` and `Novadeck-Tunnel-Pair` out of their
access logs: the first carries the owner secret.

## 1.13 What an endpoint must do (summary for the client and host)

**Host:**
1. `GET /version` (clock offset from `time`, checks `configured`, `drained`, `channels`, `slot`).
2. Dial `/r1/host` with `Novadeck-Tunnel-Admit`. On `401 clock`: correct from
   `Novadeck-Tunnel-Time`, retry once.
3. `ping` every 30 s.
4. On `open <token>`: dial `/r1/data` with `Novadeck-Tunnel-Pair: <token>`, or send `busy <token>`.
5. On the data socket: wait for `ready …` (check `cap ≥ 2.5 MiB`), then run contract 2; send
   `ack <n>` per 256 KiB received.
6. Check `GET /r1/state` on the design's schedule.

**Guest:**
1. Open `/r1/guest`, send `knock <base64url>` at once.
2. Show "waiting for your computer" on `waiting`; keep the socket open.
3. On `ready`, run contract 2; send `ack <n>` per 256 KiB received.

## 1.14 Test vectors

See `contract-tests/vectors/r1.json` (slot, knock, admission headers with and without rebind and
secret, signed bytes). Generated with RFC 8032 Ed25519 from fixed seeds; both relay builds and the
host's encoder are checked against them.

---

# Contract 2: the channel

Written by the client agent.
