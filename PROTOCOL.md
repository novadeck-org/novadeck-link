# novadeck-link protocols

Two contracts, each with its own owner:

- **Contract 1, the relay protocol (`r1` and `r2`):** what a relay does, and what a host and a guest send to
  it and get from it. Both relay builds (`node/`, `cloudflare/`) implement it, and
  `contract-tests/` checks them against it.
- **Contract 2, the channel:** everything the two endpoints say to each other through the relay,
  after `ready`. The relay never reads it.

Design and reasons: Novadeck's `architecture/tunnel-design.md` (§1, §3, §8). This file is the
contract: where they differ, this file wins, and the design is fixed to match.

---

# Contract 1: the relay protocol (`r1` and `r2`)

A slot can serve multiple computers. Each host has its own knock and control socket.
The relay version selects paths and messages independently of the channel version.

## 1.1 Words

| Word | Meaning |
| --- | --- |
| **host** | a Novadeck runner, reaching the relay as a Node client (so it can set headers) |
| **guest** | a phone or browser page, reaching the relay as a browser WebSocket |
| **slot** | a shared place on the relay, 26 characters, `[a-z2-7]` |
| **control socket** | the host's one long-lived socket per slot, `/r1/host` or `/r2/host` |
| **guest socket** | one per phone connection, `/r1/guest` or `/r2/guest` |
| **data socket** | one per guest, dialled by the host on an `open`, `/r1/data` or `/r2/data` |
| **pair** | a guest socket spliced to a data socket |
| **splice** | the moment a pair is made; after it the relay forwards binary as is |

Numbers: `u8`, `u16`, `u32` are unsigned, **big-endian**. `SHA-256`, `Ed25519` (RFC 8032, pure),
`X25519` as usual. Text is UTF-8. KiB = 1024 bytes, MiB = 1024 KiB. MUST, SHOULD, MAY as in RFC 2119.

**base64url** is RFC 4648 §5 **without padding**, decoded strictly: a decoder MUST reject `=`, any
character outside `[A-Za-z0-9_-]`, a length ≡ 1 (mod 4), and non-zero unused trailing bits (so
every byte string has exactly one encoding). Anything that fails is `malformed` (or the knock's
`4006 knock`).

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
compares the two, as bytes, in constant time. The knock addresses a host within a slot.
For the rest of this contract, K means its canonical 43-character base64url spelling.
No runner UUID or device identifier is sent to the relay.

**Two origin layouts**, set by the relay's `DOMAIN` setting (§1.12):

| Layout | When | A slot's origin | The relay answers on |
| --- | --- | --- | --- |
| **wildcard** | `DOMAIN` set, e.g. `novadeck.link` | `https://<slot>.<DOMAIN>`, or the `ORIGIN` template with `{slot}` filled in | hostnames `<slot>.<DOMAIN>` whose first label is slot-shaped (exactly 26 of `[a-z2-7]`); every other hostname gets `404 not-a-slot` |
| **single** | `DOMAIN` unset (owner mode only) | the relay's own origin (`ORIGIN` setting, else `https://` + the request's host) | its one hostname; it serves the one slot it's **bound** to (§1.9) |

An origin is written as scheme + `://` + lowercase host, with the port only when it isn't the
scheme's default, and no trailing slash. Deployments use `https`. **For local runs** a relay may set
`ORIGIN=http://{slot}.localhost:8787` with `DOMAIN=localhost` (browsers treat `*.localhost` as a
secure context, so the loader's service worker works), and the host signs that origin. It's the exact string the admission signature binds (§1.4) and the channel's prologue uses.

## 1.3 Paths

Every path below is on a slot's origin (wildcard) or the relay's origin (single).

| Path | Method | Who | What |
| --- | --- | --- | --- |
| `/version` | GET | loader, service worker, host | the relay's facts (§1.10). In single layout it reads the binding |
| `/r1/state` | GET | host | commit, drained, configured (§1.10). Never wakes a slot |
| `/r1/host` or `/r2/host` | GET + Upgrade | host | the control socket; admission in the upgrade (§1.4) |
| `/r1/guest` or `/r2/guest` | GET + Upgrade | guest | a guest socket (§1.6) |
| `/r1/data` or `/r2/data` | GET + Upgrade | host | a data socket, claiming a pair token (§1.7) |
| `/`, `/client.js`, `/sw.js`, `/loader/*` | GET | browser | the loader's files, as the loader package lists them, with the headers it lists (contract 3). Not part of contract 1 beyond being served on every slot origin, configured or not |

Anything else: `404 not-found`. A non-upgrade request to an upgrade path: `426 upgrade`. On Node,
a request target its URL parser refuses gets `400 malformed`, and a request the relay fails on
gets `500 internal`; either ends only that request. On Cloudflare the platform answers both itself.
A slot the operator denied (`DENY_SLOTS`, §1.12): `403 denied` on every path, the loader's and
`/version` included, before anything else but the per-IP rate (drain included); a guest's upgrade
is accepted and closed `4003 denied` instead, as under drain (§1.6).

**Per-IP rate.** Every request under `/r1/` or `/r2/` (upgrade or not, `/r1/state` included) counts against
a shared allowance of 50 per IP per 10 s by default. Past it, the answer is `429 rate`, on every path and every role,
checked right after drain and before any other work. A browser sees a refused guest upgrade only as
a failed handshake, and backs off. On Cloudflare this is a rate-limiting rule in front of the
Worker; on Node it's code (`IP_RATE`).

**Every HTTP answer** (refusals and JSON alike) carries:
- `Date`;
- `Novadeck-Tunnel-Time: <relay time, ms since the Unix epoch, decimal>`;
- `Cache-Control: no-store` (except the loader's files, which carry their own).

**A refusal** is an HTTP status with `Content-Type: text/plain`, a body that is exactly the reason
word, and the same word in `Novadeck-Tunnel-Reason`. A browser sees a refused upgrade only as a
failed handshake, so the relay never refuses a **guest** upgrade for a reason the phone must show:
it accepts it and closes it with a code (§1.8).

## 1.4 Admission: the host's control socket, `/r1/host` or `/r2/host`

The host sends one request header, **`Novadeck-Tunnel-Admit: <base64url>`**, at most **1024
characters**. The relay decides before accepting the socket: it either accepts it as `admitted`, or
refuses the upgrade. A control socket is never held open undecided.

### Byte layout

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 1 | `format` = `0x01` on r1, `0x02` on r2 |
| 1 | 1 | `flags`: bit 0 = rebind present; other bits must be 0 |
| 2 | 32 | slot public key (Ed25519, raw) |
| 34 | 4 | `minute`: u32, `floor(unix ms / 60000)` by the relay's clock, as the host corrects it |
| 38 | 16 | nonce, random per admission |
| 54 | 16 | instance id, independently random per slot per runner run, kept across reconnects and path changes |
| 70 | 32 | knock (§1.2) |
| 102 | 1 + n | **only if rebind:** `u8 n` (0 or 26), then the expected slot as `n` ASCII bytes; `n = 0` means "expected: no binding" |
| S | 64 | Ed25519 signature by the slot key (below) |
| S + 64 | 2 + m | `u16 m`, then `m` bytes of admission secret: the UTF-8 bytes of the setting, exact, never trimmed; `m = 0` when sending none |

`S` is 102 without a rebind, 103 + n with one. Nothing may follow the secret: trailing bytes are
`malformed`. An expected slot that isn't exactly 26 of `[a-z2-7]` (when `n = 26`), any `n` but 0 or
26, a `format` that disagrees with the path, or a set unknown flag bit: `malformed`. The rebind's new slot is always
the slot this header admits; it isn't sent.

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
| −1 | wildcard: the slot isn't denied (`DENY_SLOTS`, §1.12) | `403 denied` |
| 0 | not drained (§1.11) | accepted, then closed `4007 drained` |
| 1 | per-IP rate (§1.3) | `429 rate` |
| 2 | the relay is configured (§1.12) | `503 unconfigured` |
| 3 | the header is present, ≤ 1024 characters, decodes strictly, and parses exactly | `400 malformed` |
| 4 | wildcard: the key's slot equals the hostname's slot | `400 slot` |
| 5 | `|minute − relay minute| ≤ 1` | `401 clock` (the host reads `Novadeck-Tunnel-Time`, corrects its offset, retries once) |
| 6 | the signature verifies | `401 signature` |
| 7 | owner mode: the secret equals `ADMIT_SECRET`, byte for byte, in constant time | `401 secret` |
| 8 | not a replay: the nonce hasn't been seen for this slot (remembered until its minute can no longer pass check 5, ≤ 3 minutes, in memory, so lost on hibernation or restart); **and**, against the current control socket's own admission for this knock (kept in its attachment, so it survives hibernation), a header from the **same instance** with the same nonce or an earlier minute is refused | `409 replay` |
| 9 | wildcard: the relay takes new slots, or this slot has had a host admitted before (`NO_NEW_SLOTS`, §1.11) | `503 new-slots` |
| 10 | single layout: the binding (§1.9) admits this slot, applying the rebind if asked | `403 not-this-relay` / `409 conflict` / `409 replay` |

Both builds repeat deny, drain and configuration checks at the slot. Before check 8,
compare the front's verified secret hash against the slot's own settings on every host
admission, including warm objects. Require explicit null for open mode or the matching
32-byte SHA-256 digest in lowercase hex for owner mode. Use constant-time comparison.
Missing, malformed or mismatched values give `401 secret`. Only the front supplies this field.

After check 8, count distinct knocks with a control or surviving pair across both versions.
Expire dead controls first. A new knock at `maxHosts` gets `503 slot-full`. Reconnects and
replacements fit even after the operator lowers the limit. The prospective new binding
starts empty. A refused move leaves the incumbent hosts alone.

Checks 0–8 change nothing about admissions. Only checks 9 and 10 can change state, and only on a pass: check 9 records
the slot as known (once per slot), check 10 the binding. Open mode
ignores any secret sent. Wildcard layout ignores the rebind (there is no binding).

**On pass** install one control per (slot, K) across both path versions. Serialize
the decision through installation or abort. Only a predecessor for that same K is displaced.
- **Same instance id** as the current control socket: the older one is closed with `1000
  superseded`.
- **Different instance id:** the older one is closed with **`4004 replaced`** (that host backs off
  for an hour and says so).
- The socket's attachment keeps the admission's instance, minute and nonce (check 8), and in owner
  mode `SHA-256(secret)`, which each of its data sockets copies (§1.11).
- Waiting guests are then checked against the new knock (§1.6).

Every refusal leaves the current control socket, its reservations and its pairs untouched (a
`conflict` included).

**Spliced pairs are independent of the control socket.** No control-socket close, replacement
(1000 or 4004), heartbeat close or readmission touches them. A pair ends only by §1.7 (either side,
a limit), §1.9 (`rebound`), §1.11 (drain, a changed secret) or a denied slot (§1.12, `4003 denied`).

### Control socket messages (text only; binary closes it with `4006 binary`)

| Direction | Message | Meaning |
| --- | --- | --- |
| host → relay | `ping` | liveness, every **30 s**. Answered `pong` (on Cloudflare by auto-response, without waking the slot) |
| host → relay | `admit?` | r1 only, ask for installation confirmation |
| relay → host | `admitted` | r2 once before any open, or r1 in response to the query, only after successful installation on the current control |
| relay → host | `open <token>` | a checked guest's turn: dial the control's version of the data path with `<token>` within 10 s, or answer `busy` |
| host → relay | `busy <token>` | the host won't take this guest: the guest is closed `4001 busy` and the reservation is freed. Ignore a token that is unknown, used, expired or owned by another control |
| relay → host | `pong` | answer to `ping` |

`<token>` is 32 random bytes, base64url (43 characters), compared as an exact string. It's
single-use, bound to this control socket (stricter than the design's "instance") and one guest, and
dies after 10 s, on splice, on `busy`, or when this control socket goes.

Unknown text from the host is ignored, and the host ignores unknown text from the relay (room for
additive messages). A message over 256 bytes closes the socket with `4006 size retry=5`; binary,
`4006 binary retry=5`.

**Liveness.** The relay keeps the time of the last `ping` (its admission time until the first).
- **Live:** last ping ≤ 45 s ago. A guest arriving otherwise waits as if the host were offline.
- **Dead:** last ping > 60 s ago (two intervals). The relay closes it with `4008 heartbeat` at its
  next event or alarm.
- A missed or refused dial never drops the control socket.
- **On loss or replacement**, void only that control's reservations. Its named and r1
  `checked` or `pairing` guests return to `waiting` with a fresh deadline. Send `waiting`,
  apply the waiting bounds and check the new control before another open. Close pending
  `any` guests with `4000 offline`. A late close cannot displace the new socket.
- **The relay looks again by itself.** Cloudflare auto-answers pings without waking the slot, so a
  host that recovers on the same socket brings no event. So, while a control socket exists and any
  guest is `waiting` or `checked`, the relay re-evaluates (liveness, knocks, the queue) at least
  every **10 s**, and at the next `open` turn, with no new connection needed. A waiting guest is
  checked within 10 s of the host's first ping after it recovers; a queue drains at the `open` rate
  on its own.

### Rolling out the shared slot reader

The reader still advertises r1 alone. A current r1 control may query installation
with `admit?`. The reader replies `admitted` only after successful installation,
including a second check of the front's verified mode and secret hash against the
slot's settings before replay or binding changes. A mismatch gives `401 secret`.
Old hosts receive no unsolicited confirmation. A 101 or pong cannot confirm installation.

Keep one r1 control per slot. A second r1 admission replaces the first even with a
different knock. An r1 ping received before the next heartbeat sweep refreshes
liveness. Keep r1's slot-wide 24 pending seats. Only a new r1 knock joining
16 or more waiting guests evicts the oldest r1 waiter. Requeue all checked and
pairing r1 guests without eviction on loss, replacement or wake. An r1 guest
queued behind eight reservations waits for a free reservation before testing
pair capacity.

During a mixed deployment an r1 guest can match any live control by knock. Each
knock's queue and limits count guests from both paths. Controls on different knocks
can coexist when at least one uses r2. A new control always replaces the one for its
own knock. On a shared slot count every distinct knock with a control or surviving
pair toward `MAX_HOSTS` (1–65, default 16). Invalid settings disable upgrades. A new
knock at capacity gives `503 slot-full`. Account for the control being displaced.

Write v1 attachments for r1 with extra ownership fields that the previous build
ignores. Until r2 is enabled this allows rollback with live sockets. Once r2 is
enabled, the minimum rollback is this reader, which also understands v2 attachments.

## 1.5 Limits

Defaults; a relay may set its own (§1.12) and publishes them (§1.10, and the host's `ready`).

| Limit | Default | Over it |
| --- | --- | --- |
| unassigned guests per slot across versions, before the first knock or open | 24 | evict the oldest with `4000 evicted` |
| pending guests per K (`waiting`, `checked`, `pairing`) | 24 | evict the oldest waiting guest with `4000 evicted`, or refuse the newcomer `4001 full` if none is waiting |
| waiting r1 guests across the slot | 16 on arrival | only a new r1 knock joining 16 or more waiting r1 guests evicts one existing r1 waiter, oldest first. Returning guests keep their seats |
| waiting per K | 16 | evict the oldest waiting guest with `4000 evicted`. Preserve r1 guests returning to waiting |
| waiting across all knocks with neither a control nor a pair | 16 × maxHosts | evict the oldest with `4000 evicted`. Preserve returning r1 guests |
| first frame (knock) deadline | 5 s (a `ping` doesn't extend it) | `4006 knock retry=5` |
| `waiting` and `checked` deadline | 10 min from arrival (or from going back to `waiting`) | `4000 offline` |
| data reservations per K | 8 | the guest whose turn comes waits for the next turn |
| reservation deadline (`pairing`) | 10 s | guest closed `4001 timeout`, token void |
| `open` rate per K | 4 per second, burst 8 | the queue moves at this rate |
| spliced pairs per K (reservations count) | 16 | the guest whose turn comes is closed `4001 pairs` |
| per pair, per direction: bytes in any 10 s | `rate × 10 s + burst`: 8 MiB/s × 10 s + 4 MiB = 84 MiB | pair closed `4006 rate retry=10` |
| unacked bytes per receiving socket (the **cap**) | 4 MiB; floor 2.5 MiB | pair closed `4006 backlog retry=5` |
| text before splice except the first r2 `open any ` (§1.6) | 256 bytes | `4006 size retry=5` |
| message size after the splice (binary) | 65,535 bytes | pair closed `4006 size retry=5` |
| per IP, every request under `/r1/` or `/r2/` | 50 per 10 s | `429 rate` (§1.3) |

**The pair rate** is "8 MiB/s averaged over 10 s, plus a burst of 4 MiB" (design §3), counted in
whole seconds of the relay's clock: for each direction of a pair, the bytes forwarded in the current
second and the 9 before it, plus the message at hand, may not pass `rate × 10 + burst`. A message
that would pass it closes the pair instead of being forwarded. The window is kept in memory: a slot
hibernates only after 10 s of quiet, when the window is empty anyway. The host paces against this.

The pair limits `RATE`, `BURST` and `CAP` are settable (§1.12). The cap's floor is `2 × (1 MiB window + 256 KiB
receipt step)` = 2.5 MiB (design §3); `RATE` and `BURST` must each be at least 64 KiB, so a
maximum-size message always fits. A relay configured below a floor is `unconfigured`.

## 1.6 The guest, `/r1/guest` or `/r2/guest`

Ordinary browser upgrade. Drain, unconfigured and denied upgrades close immediately
with `4007 drained`, `4003 unconfigured` and `4003 denied` respectively. Otherwise the
guest occupies one unassigned seat until its first message, due within 5 seconds.
Answer `ping` with `pong` throughout. It never counts as that message or extends a deadline.

| Path | First text | If no match is live |
| --- | --- | --- |
| r1 | `knock K` | `4002 unknown-phone` if another host is live, otherwise wait and recheck when one becomes live |
| r2 | `open K` | wait for K even when another host is live |
| r2 | `open any K [K ...]` | `4000 offline` |

Require single ASCII spaces and strict K values. For `any`, supply 1 through `maxHosts`
distinct knocks in preference order. Only the first r2 text starting with `open any `
gets a size limit of 8 + 44 × maxHosts bytes (712 by default). Check size before parsing.
Wrong version, missing message, bad syntax or duplicate gives `4006 knock retry=5`.
Binary gives `4006 early retry=5`. Ignore later in-limit text apart from `ping`.

Move the seat atomically to one host. Named requests only match the specified K.
For `any` select the first live match with pair capacity and an available or evictable
pending seat. If all live matches lack pair capacity give `4001 pairs`. If some have
pair capacity but none has a seat give `4001 full`. A full reservation queue or empty
rate bucket delays a turn. Discard the list after selection or refusal. Keep only K on
the socket, never send the offer to hosts or try another host on the same connection.

**Then:**

| State | Leaves when |
| --- | --- |
| `waiting` (host offline or not live; the relay sends text `waiting`) | the host is admitted or proves live → checked; deadline → `4000 offline`; evicted → `4000 evicted` |
| `checked` (knock matched the control socket's) | its turn at the `open` rate with a free reservation → `pairing`; at 16 pairs → `4001 pairs` |
| `pairing` (`open` sent to the host) | the data socket claims the token → `spliced` (sent `ready`); `busy` → `4001 busy`; 10 s → `4001 timeout`; control gone → `waiting` for named guests or `4000 offline` for any |
| `spliced` | §1.7 |

On r1 the guest accepts `ready` with optional space-separated extensions. On r2
require exactly `ready host=K` naming one offered knock, including for an r1 host.
Close `4006 protocol` on a malformed, duplicate or unoffered selection before Noise.
Only a successful Noise handshake with the matching key authenticates a host.
A relay answer cannot change a pin or sign a guest out. An r1 mismatch still discloses
whether any host in the slot is live (see `PRIVACY.md`).

## 1.7 Pairing and the splice, `/r1/data` or `/r2/data`

Dial the control's path version with **`Novadeck-Tunnel-Pair: <token>`** outside the URL.
Atomically check slot, control id and version, K, pairing guest and expiry and consume
the token before accepting. A different path cannot claim or consume a reservation.
A failed data installation closes its claimed guest with `4008 lost`. Closing a guest before the splice voids its reservation.
- **No live reservation** (unknown, used, expired, voided, guest gone): `404 reservation`. Other
  reservations are untouched.
- **Drained / unconfigured / denied slot:** accepted and closed `4007 drained` / refused `503
  unconfigured` / refused `403 denied`.
- **Claimed:** the relay accepts the socket, maps the two to each other, then sends, in this order:
  1. to the guest, `ready` on r1 or `ready host=K` on r2
  2. to the data socket: `ready rate=<bytes/s> burst=<bytes> cap=<bytes>`

  and starts forwarding. Nothing forwarded reaches either socket before its `ready`. Data socket parameters are
  `key=value`, decimal, space-separated; endpoints ignore keys they don't know. If `/version`
  differs, `ready` wins. **The host refuses a `ready` whose `cap` is missing or under 2.5 MiB, or
  whose `rate` or `burst` is missing,** by closing its data socket `4005 relay-limits` (the guest sees
  4005 cross; "this relay's limits are too tight").

**After `ready`:**
- **Binary** is forwarded to the other socket as is: the same bytes, one message for one message,
  in order. The relay never parses it. (Contract 2 sends the two negotiation messages, ≤ 64 bytes
  each, then one Noise message per WebSocket message, ≤ 65,535 bytes.)
- **Text** is only between a socket and the relay, and never forwarded. Exactly two are allowed:
  - `ping` → the relay answers `pong`. Nothing else: no counters, no deadlines.
  - `ack <n>` → a delivery receipt (below).

  Any other text closes the pair `4006 text retry=5`.

### Delivery receipts (`ack`)

Each socket of a pair counts the binary payload bytes it has received from the relay on this pair
(every binary message, negotiation and Noise overhead included; text not counted).

- **When:** a socket MUST send exactly one `ack <n>`, `n` its running total, for each binary message
  that takes its total across a 256 KiB boundary (a message is at most 65,535 bytes, so it crosses
  at most one), and MUST NOT send others. A smaller tail stays unacked.
- **Format:** `n` is decimal ASCII, 1 to 15 digits, no leading zero, no sign, no spaces besides the
  one after `ack`.
- **Order:** a due `ack` is written before anything else on that socket, credit frames included.
- **The relay keeps,** per socket, `forwarded` (binary bytes it sent to that socket) and `acked`
  (its last good `n`), in the socket's attachment.

The pair is closed **`4006 ack retry=5`** on a bad receipt (any text starting `ack ` that breaks a
rule):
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

**Rebuilt after hibernation** (Cloudflare): a spliced socket whose other half is gone, and a socket
whose attachment format the build doesn't know, are closed `4008 lost`; the peer reconnects.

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
| 4002 | `unknown-phone` | `unknown-phone` | r1 has live hosts but none matches this knock |
| 4003 | `not-this-relay` | `not-this-relay`, `secret`, `unconfigured`, `rebound`, `denied` | the slot isn't admitted or bound here; `secret`: the owner's secret changed; `unconfigured`: the relay isn't set up; `rebound`: the binding moved to another slot; `denied`: the operator turned the slot away (§1.12) |
| 4004 | `replaced` | `replaced` | another instance took this knock (control socket only) |
| 4005 | `update` | (endpoints only: `update`, `relay-limits`) | `update`: versions don't overlap; `relay-limits`: the relay's `ready` limits are too tight |
| 4006 | `limit` | `rate`, `backlog`, `ack`, `text`, `size`, `binary`, `knock`, `early`; the relay's always end with `retry=<s>` | a capacity or traffic limit was hit; an endpoint's 4006 without `retry` means 5 s |
| 4007 | `drained` | `drained` | the operator is shedding traffic |
| 4008 | `lost` | `lost`, `heartbeat` | the other side dropped without a close, or a socket missed its heartbeat; retry |

**Reason format:** space-separated words, the first a detail word from the column above, then
optional `key=value` (only `retry=<seconds>` today). At most 123 bytes. Endpoints decide on the
code, and use the reason only for words and `retry`. Endpoints may send their own reasons with these
codes (the host's `4006 … retry=…`, the channel's `4008 heartbeat`).

`1000 superseded` closes a control socket replaced by its own instance.

## 1.9 Single layout: the binding (owner mode)

The relay stores **one bound slot** (or none).

The relay stores the binding with the admission minute that last moved it, and the nonces of the
admissions that moved it in that minute (at most 32; a new minute starts the list again).

- **Admission without a rebind:** no binding → this slot becomes bound; bound to this slot → pass;
  bound to another → `403 not-this-relay`.
- **Admission with `rebind {expected}`**, a compare-and-set, decided before any socket is installed
  or replaced:

  | Current binding | Result |
  | --- | --- |
  | already this slot | pass (an idempotent retry) |
  | equals `expected` (`n = 0`: no binding) | moves to this slot, in one step, then pass; **unless** the admission's minute is before the minute that last moved it, or is that minute and its nonce is on the list (or the list is full): `409 replay`, nothing changed (a replayed rebind can't undo a later one) |
  | anything else | `409 conflict`, nothing changed |

  A fresh rebind in the same minute as the last move passes. A host whose rebind gets `409 replay`
  anyway retries in the next minute, with a fresh nonce.

- **When the binding moves,** every socket of the old slot is closed **`4003 rebound`** (control,
  guests, pairs: both sides).
- `/version` carries the bound slot (`slot`, or `null`). A new install with no earlier slot sends the
  current binding as `expected`.
- Guests on a single-layout relay belong to the bound slot. With no binding, named guests wait until their deadline and `any` closes immediately (§1.6).

Open mode is never single layout (§1.12).

## 1.10 `/version` and `/r1/state`

`GET /version` → `200`, `application/json`:

```json
{
  "relay": "novadeck-link",
  "commit": "<build commit, or \"dev\">",
  "loader": "<the loader build's id>",
  "policy": {"format": 1, "revision": 1, "digest": "<policy file SHA-256>", "mode": "any", "keys": []},
  "protocols": ["r1", "r2"],
  "maxHosts": 16,
  "channels": [1],
  "mode": "open",
  "layout": "wildcard",
  "rate": 8388608,
  "burst": 4194304,
  "cap": 4194304,
  "drained": false,
  "newSlots": true,
  "configured": true,
  "time": 1765123456789,
  "slot": null
}
```

- `policy` identifies the policy embedded in the served worker. Its digest covers the exact
  UTF-8 bytes of the policy file, including its final newline. The keys are public key ids.
  A missing or invalid policy produces `null` and the relay refuses its loader and worker paths.
- `protocols` lists relay path versions. `maxHosts` gives the effective host bound.
- `channels`: the channel versions the served loader speaks (from the loader package).
- `mode`: `open` or `owner` (`owner` when the setting is missing; the setting's raw value is never
  echoed, so an unknown mode shows `owner` with `configured: false`).
- `layout`: `wildcard` or `single`.
- `newSlots`: `false` while the relay refuses hosts of slots it hasn't admitted before (§1.11).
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

**Drained** (`DRAIN=1`): every upgrade on either prefix is accepted and closed
at once **`4007 drained`**, before any other check but a denied slot's (§1.12). `/version`, `/r1/state` and the loader's files
answer, with `drained: true`. Existing sockets are closed `4007 drained` at the slot's next event or
alarm on a drained build (a spliced pair: both sides; waiting, checked and pairing guests: 4007, not
4000). Drain takes precedence over ordinary pairing and expiry.

**A changed secret** (owner mode). Each control and data socket keeps `SHA-256(secret)` it was
admitted under. Once per wake, at the slot's first event, a socket whose hash isn't the current
secret's, or that has none in owner mode (a switch from open), is closed:
- a control socket: **`4003 secret`**;
- a pair: the host's data socket `4003 secret`, the guest `4000 offline`.

**No new slots** (`NO_NEW_SLOTS=1`, wildcard layout; the switch for a slow build-up of slots, where
drain is for an incident). A slot records that it's known at its first admitted host, once, in its
own storage. While the switch is on, a host whose slot isn't known is refused **`503 new-slots`**
(check 9, after the signature and secret, so only the slot key's holder learns anything from it).
Known slots carry on as before: their hosts, guests and pairs see no change. Slots admitted before
a relay version that records them aren't known yet, so turn the switch on only after the hosts that
should keep working have been admitted once on such a version (every deploy readmits the online
ones). `/version` says `newSlots: false`. Ignored in the single layout, where the binding decides
(`newSlots` stays `true` there). On Node, "known" lives in `STATE_DIR`, so the switch needs it: a
relay with the switch on and no `STATE_DIR` refuses to start. It keeps one small file per slot ever
admitted, which an open relay's operator may prune of slots long unseen (a pruned slot is new again).

**Unconfigured** (§1.12): host admission `503 unconfigured`; a guest upgrade accepted and closed
`4003 unconfigured`; a data upgrade `503 unconfigured`; `/version`, `/r1/state` and the loader's
files answer with `configured: false`; everything else `503 unconfigured`.

## 1.12 Settings

The same names in both builds (Worker vars and secrets; environment variables for Node).

| Setting | Values | Default | Notes |
| --- | --- | --- | --- |
| `MODE` | `open`, `owner` | `owner` | anything else: unconfigured |
| `ADMIT_SECRET` | 32–256 bytes | none | the UTF-8 bytes of the value, exactly as set: the relay never trims it. Mind a trailing newline from a file; `wrangler secret put` strips trailing whitespace itself, so a secret must not end in whitespace. Owner mode needs it; shorter, longer or missing: unconfigured. Ignored in open mode |
| `DOMAIN` | e.g. `novadeck.link` | none | set: wildcard layout. Unset: single layout, which needs owner mode (open + single: unconfigured) |
| `ORIGIN` | an origin | wildcard: `https://<slot>.<DOMAIN>`; single: `https://` + request host | single layout: the one origin (set it behind a proxy). Wildcard: a template with exactly one `{slot}`, for local runs (`http://{slot}.localhost:8787`). Not `http(s)://host[:port]`: unconfigured |
| `DRAIN` | `1` or not | not | |
| `MAX_HOSTS` | decimal integer 1–65 | 16 | concurrent hosts per slot. Invalid values give `configured: false` and report 16 |
| `NO_NEW_SLOTS` | `1` or not | not | wildcard layout: refuse hosts of slots not admitted before (§1.11) |
| `HSTS` | `1` or not | not | every answer the relay makes carries `Strict-Transport-Security: max-age=31536000; includeSubDomains` (no `preload`). In the wildcard layout only answers for slot names do, never the bare domain's or another name's, so it pins each slot's name and the names under it, nothing else of the domain. Set it only where those names are https for good: a browser then refuses plain http to them for a year. Node sends it only with `TRUST_PROXY=1`, as it serves no TLS itself. On Cloudflare, answers the platform makes (its rate rule's `429`, its error pages) don't carry it |
| `RATE`, `BURST`, `CAP` | bytes | 8 MiB/s, 4 MiB, 4 MiB | `CAP` under 2.5 MiB, `RATE` or `BURST` under 64 KiB: unconfigured |
| `RELAY_POLICY` | JSON text | absent | build verification policy supplied at deploy or Node startup |
| `COMMIT` | text | `dev` | set by CI |
| `DENY_SLOTS` | slots, separated by commas or whitespace, each as a slot, its hostname or its URL | none | wildcard layout (the single layout ignores it): each answers `403 denied` on every path, a guest's upgrade `4003 denied` (§1.3). Its live sockets close `4003 denied` at the slot's next event that names it (a control socket's), or when a request to the slot under `/r1/` or `/r2/` reaches the front, which tells the slot's object; from then on it admits nothing, even from a front on older settings. An entry that is none of these: unconfigured. For a slot serving abuse; on Cloudflare a change is a new deploy of settings, no code |
| `PORT`, `HOST`, `STATE_DIR` | Node only | 8787, 127.0.0.1, none | `STATE_DIR` keeps what slots store across restarts: the single layout's binding, and which wildcard slots are known (one file per slot; `NO_NEW_SLOTS` needs it) |
| `TRUST_PROXY` | Node only | off | `1`: the client IP from `X-Forwarded-For`'s last hop, the host from `X-Forwarded-Host`; `HSTS` takes effect |
| `IP_RATE` | Node only | 50 | requests under `/r1/` or `/r2/` per IP per 10 s |
| `LOADER_MODULE` | Node only | none | a path to a built `serve.js` to serve instead of the workspace's `@novadeck-link/loader/serve` |
| `TEST_TIMESCALE` | tests only | 1 | divides every relay deadline; never set in a deployment |

Self-hosters behind a proxy keep `Novadeck-Tunnel-Admit` and `Novadeck-Tunnel-Pair` out of their
access logs: the first carries the owner secret.

## 1.13 What an endpoint must do (summary for the client and host)

**Discovery for both peers.** Get a fresh, uncached `/version` before each new guest
or control attempt. Require HTTP 200, `relay` equal to `novadeck-link`, and the usual
configuration, policy, clock, drain and binding checks. Require nonempty arrays of
distinct values, strings matching `^r[1-9][0-9]*$` for protocols and JSON integers
1–65,535 for channels. Ignore unknown fields. Select r2 whenever listed and require
integer `maxHosts` from 1 to 65. Only exactly `["r1"]` without `maxHosts` allows the
slot's founder to use the old host path. Other hosts or unsupported protocols require
a relay update. A failed or inconsistent read authorizes no new dial or code. Keep
the current connection and pins, preserve any specific refusal and retry discovery
with backoff. Never infer r1 from failure. After a front change start a fresh attempt.
Data follows its existing control through changes. Only the channel handshake picks a channel.

**Host**

1. Discover the protocol (§1.10). Use `/r1/state` only for status.
2. Dial the selected host path with `Novadeck-Tunnel-Admit`. On `401 clock` correct from
   `Novadeck-Tunnel-Time`, retry once. Require `admitted` on this attempt before issuing
   codes, completing rebind or recovery, or sharing state. Invalidate confirmation on
   loss. Neither 101 nor a pong confirms admission. Query with `admit?` on r1 and
   decline early opens immediately with `busy <token>` until eligible. On an old relay
   a solicited pong and fresh discovery confirming mode, origin and binding allow
   only the founder to serve existing paired devices on its existing binding.
   Show `update-relay`. A late confirmation only counts on the same current attempt.
3. `ping` every 30 s. Ignore text it doesn't know.
   - **`1000 superseded` on its newest control socket** (one it didn't replace itself): readmit at
     once with a fresh nonce. That's how a replayed header loses the slot again. On an older socket
     it replaced itself: ignore it.
   - **`4004 replaced`:** another instance holds this knock; back off an hour and say so.
   - **`503 slot-full`** at admission means the slot has no room for another host.
     Back off for an hour or until settings change.
   - **`503 new-slots`** at admission: the relay takes no new computers for now; back off an hour
     and say so.
   - **`403 denied`** on any request (`/version`, `/r1/state`, admission), or **`4003 denied`**:
     the relay's operator turned this slot away; back off an hour and say so (another relay, or a
     new slot, is the way on).
   - Any other close: readmit with backoff (0.5–3 s random first, after a 1006).
   - **Act on the close frame, not the connection's end.** Under `wrangler dev`, when the relay
     closes a socket, the close frame arrives at once but the TCP connection stays open until the
     slot's object next sleeps (~10 s). Production Workers end it promptly (tens of ms after the
     frame, measured on novadeck.link). A client that waits for the connection to end would hear of
     a close late wherever this happens: give ws for Node a `closeTimeout` of about 2 s (30 s by
     default), as browsers do.
4. On `open <token>`: dial the same version's data path with `Novadeck-Tunnel-Pair: <token>`, or send `busy <token>`.
5. On the data socket: wait for `ready …` (refuse a missing or low `cap` with `4005 relay-limits`), then run
   contract 2; send `ack <n>` per 256 KiB boundary crossed, before anything else on that socket.
6. Check `GET /r1/state` on the design's schedule.

**Guest:**
1. Discover the protocol and send §1.6's first text immediately. For r1 try one
   pinned key per socket. For r2 offer only locally held keys for this slot, in
   successive batches of at most `maxHosts`. Back off after a failed pass.
2. Show "waiting for your computer" on `waiting`; keep the socket open.
3. Validate `ready` (§1.6), then run contract 2; send `ack <n>` per 256 KiB boundary crossed.

## 1.14 Test vectors

See `contract-tests/vectors/r1.json` and `contract-tests/vectors/r2.json` (use the first admission's clock for r2 refusals): slot, knock, admission headers with and without rebind and
secret, signed bytes, and refusals (each a header with the status and reason it must get from a
fresh open-mode wildcard relay, or the owner-mode one named). Generated with RFC 8032 Ed25519 from
fixed seeds, and recomputed independently in review; both relay builds and the host's encoder are
checked against them.

## 1.15 Known gaps (before open mode ships)

- **A replay of another instance's header** (seen only by TLS's far end, the relay operator) within
  its 3 minutes, on a slot that hibernated since, takes the slot with `4004` for the real host,
  which backs off an hour. The design accepts the operator's view of headers (promise A); a later
  `r` version could bind admission to a relay challenge.
- **The receiver that acks without reading** (design §3) is bounded only by Cloudflare's buffers; a
  platform check runs before open mode.

## 1.16 Changes

**r2 and the shared slot reader**

The admission format now binds the protocol. Controls, queues and pair limits are
per knock on both paths. r2 adds explicit confirmation, named and ordered opens
and an identified ready reply. The slot reads v1 attachments as r1, recovers a
paired data socket's knock only from its reciprocal guest and rechecks old
reservations with new tokens. Unknown formats and inconsistent pairs close
`4008 lost`. Attachment v2 retains counters, ids, secret hashes and deadlines,
and records the path, selected knock, pending request kind and owning control
id and version. On wake revalidate each reservation against that control.

**Draft 4:**
- ⚑ Host: `403 denied` on any request and `4003 denied`: the operator turned the slot away
  (`DENY_SLOTS`, §1.12): back off an hour and say so (§1.13). Every path on the slot answers
  `403 denied`, a guest's upgrade `4003 denied` (§1.3).
- ⚑ Host: `503 new-slots` at admission, while a wildcard relay refuses slots it hasn't admitted
  before (`NO_NEW_SLOTS`, §1.11, check 9): back off an hour and say so (§1.13). `/version` gains
  `newSlots`. A slot is recorded as known at its first admitted host.
- Node: a request target its URL parser refuses gets `400 malformed`, and a request the relay
  fails on gets `500 internal`, each ending only that request (§1.3). The Node relay exited on both.
- `HSTS=1`: `Strict-Transport-Security` on every answer the relay makes for a slot's name (§1.12).
  `novadeck.link` sets it.

**Draft 3:**
- A rebind in the same minute as the binding's last move passes with a fresh nonce; `409 replay`
  only for an earlier minute or a nonce already used to move it (§1.9). Hosts need no change.
- ⚑ Host: a bad `ready` is closed `4005 relay-limits`, not `4005 update`, as contract 2 has it
  (§1.7, §1.8).
- Endpoints: act on a close frame without waiting for the TCP end; under `wrangler dev` it comes
  ~10 s later, in production within tens of ms (§1.13).

**Draft 2** (from review; ⚑ = endpoints must change):
- ⚑ Host: on `1000 superseded` of its newest control socket, readmit at once (§1.13).
- ⚑ Host: refuse a `ready` with a missing or low `cap` (or no `rate`/`burst`) with `4005` (§1.7).
- ⚑ Both: `ack` is MUST, exactly one per 256 KiB boundary crossed (§1.7).
- ⚑ Both: base64url is strict, no padding (§1.1); the secret is the setting's exact UTF-8 bytes.
- ⚑ Both: a 4006 from the relay always carries `retry=<s>`; one without means 5 s (§1.8).
- ⚑ Host: a rebind can get `409 replay` (minute at or before the binding's last move): retry next
  minute (§1.9). A same-instance header older than the current socket's: `409 replay` (§1.4).
- Guest `ping` is answered any time and is never the first message (§1.6).
- The pair rate is a 10 s window, `rate × 10 + burst` (84 MiB), as the design says (§1.5).
- Per-IP rate is checked right after drain, before anything else, on every `/r1/` request (§1.3).
- Pairs are independent of the control socket (§1.4). The relay re-checks queued guests every 10 s
  while a host socket exists (§1.4). A guest sent back to `waiting` restarts its deadline.
- Expected slot not slot-shaped: `malformed`. Knock compared in constant time. `busy` with an
  unknown token is ignored. `/version` gains `loader`. Floors for `RATE`/`BURST`.
- Known gaps listed (§1.15).
- `ORIGIN` as a wildcard template for local runs over `http://<slot>.localhost:<port>` (§1.2).

## 1.17 Running your own relay

Novadeck uses its own relay unless you choose **My own** in its settings and give the relay's
address (one origin, `https` except for a local try, with no path and no slot) and secret. Run your own in **owner mode**: it admits only hosts that know its secret
(§1.11). Pick one of three setups.

| Setup | Slots | Address for **My own** | You need |
| --- | --- | --- | --- |
| **A. Cloudflare, `workers.dev`** | one per relay | `https://novadeck-link-relay.<you>.workers.dev` | a Cloudflare account |
| **B. Cloudflare, your own domain** | any number | `https://<your domain>`: the domain, not a slot's | a domain on Cloudflare used for nothing else (the route takes every proxied name in it) |
| **C. Node** | one (single layout) or any number (wildcard) | the TLS proxy's public address: the hostname (single) or the domain (wildcard) | a server, a TLS proxy, and a wildcard certificate for the wildcard layout |

Common to all three:

- A shared slot can hold 16 concurrent hosts by default. To raise the limit, set
  `MAX_HOSTS` to an integer up to 65 in the Worker variables or Node environment.
  A pair keeps a place after the control disconnects. At `503 slot-full`, wait
  for a place to clear or raise the limit. Lowering it leaves incumbents connected.
  Check `protocols`, `maxHosts` and `configured` on `/version` after a change.
- For an existing deployment, first install the build that reads both attachment
  versions and guards admissions while still advertising r1. Confirm that it is live
  before enabling r2 or rotating a secret. Roll back to that reader if necessary.

- **To build it:** Node 26 or later, and pnpm at the version `package.json` pins
  (`npm install -g pnpm@12.16.1`; Node 26 has no corepack).
- **The secret** is 32 to 256 bytes, taken exactly as set, and must not end in whitespace (§1.12).
  Make one with `openssl rand -base64 48 | tr -d '\n'`, and keep it out of your shell history (a
  file, or your password manager). Until it's set, the relay refuses every host with
  `503 unconfigured`. That matters because on a single-layout relay the first host admitted takes the
  relay (§1.9).
- **Choose a build policy.** An owner relay can serve unsigned source builds with `any`.
  In that mode a structurally valid signed envelope with no matching configured key is treated
  as unsigned. Release and key-list modes require a valid signature from an allowed key.
  An open relay serving official releases uses `release` with its approved signing keys.
  Supply the same complete JSON on every deployment. For the examples below, set and export
  `RELAY_POLICY` from the repository root, preserving the file's final newline:

  ```sh
  RELAY_POLICY=$(cat policy/relay.json; printf '.')
  export RELAY_POLICY=${RELAY_POLICY%.}
  ```

- **Check the relay** with `curl <address>/version`. It should show `"configured": true`, the
  `mode` you chose and the `layout`: `single` for A and the one-origin case of C, `wildcard` for B and
  the wildcard case of C. A wildcard relay answers only on slot-shaped names (26 of `[a-z2-7]`, §1.2),
  so check it on one: `curl https://aaaaaaaaaaaaaaaaaaaaaaaaaa.example.com/version`.
- **In Novadeck,** paste the address into **My own**, with the secret beside it. Novadeck reads
  `<address>/version`: `single` means the address is the computer's slot origin. A wildcard relay's
  bare domain answers `404 not-a-slot`, so Novadeck reads `/version` on `<slot>.<domain>` instead,
  which must say `wildcard`, and hosts sharing a slot use the same name.
- **Changing the secret** closes the hosts admitted under the old one with `4003 secret` at their
  slot's next event (§1.11). Novadeck asks for the new secret. On Cloudflare a new secret reaches
  every running copy of the relay within about 15 s, and up to 5 minutes for a slot that's in use.
- **Keep `Novadeck-Tunnel-Admit` and `Novadeck-Tunnel-Pair` out of any access log** you run: the first
  carries the secret.

### A. Cloudflare, `workers.dev` (one slot per relay)

The repo's top-level `cloudflare/wrangler.jsonc` is this setup: owner mode, the single layout, on
your account's `workers.dev` subdomain. New accounts have `workers.dev` on. It runs on Cloudflare's
SQLite-backed Durable Objects.

```sh
git clone https://github.com/novadeck-org/novadeck-link && cd novadeck-link
pnpm install --frozen-lockfile && pnpm -r build
cd cloudflare
npx wrangler login
npx wrangler deploy --var "RELAY_POLICY:$RELAY_POLICY" --env=""             # the top level; prints https://novadeck-link-relay.<you>.workers.dev
npx wrangler secret put ADMIT_SECRET --env=""     # paste the secret
```

Wait a minute after setting the secret, then paste the address `wrangler deploy` printed into
Novadeck > **My own**, with the secret. For a separate
slot, deploy a second relay: `npx wrangler deploy --var "RELAY_POLICY:$RELAY_POLICY" --env="" --name novadeck-link-relay-2`, then
`npx wrangler secret put ADMIT_SECRET --env="" --name novadeck-link-relay-2`. Each name gets its own
address and its own slot storage.

A `workers.dev` relay has no zone, so no per-IP rate rule (§1.3): the secret keeps out other hosts,
but anyone who knows the address can still open guest sockets, which wake the relay's one Durable
Object on your account. Setup B can add the rule.

### B. Cloudflare, your own domain (one relay for many computers)

In the wildcard layout each pool gets its own `<slot>.<your domain>`. Use a
domain (a Cloudflare zone) that serves nothing else: the route `*.example.com/*` sends every proxied
name in the zone to the relay, which answers `404 not-a-slot` for anything that isn't a slot, so a
`www` or `api` there would stop working. Universal SSL covers one wildcard level, so
`*.relay.example.com` would need Cloudflare's Advanced Certificate Manager. Add an
environment to `cloudflare/wrangler.jsonc` beside `novadeck-link`, with your domain in place of
`example.com`:

```jsonc
"mine": {
  "name": "novadeck-link-mine",
  "workers_dev": false,
  "routes": [{ "pattern": "*.example.com/*", "zone_name": "example.com" }],
  "durable_objects": { "bindings": [{ "name": "SLOT", "class_name": "SlotObject" }] },
  "vars": { "MODE": "owner", "DOMAIN": "example.com", "COMMIT": "dev" },
  "observability": { "enabled": false, "logs": { "enabled": false } }
}
```

Then:

1. In the zone's DNS, add `*` as an `AAAA` record to `100::`, proxied (orange cloud). The address
   is never reached: the route answers first. Cloudflare's Universal SSL covers `*.example.com`.
2. Before enabling r2, set one zone rule counting both `/r1/` and `/r2/` prefixes
   against the same per-IP allowance (§1.3).
3. `npx wrangler deploy --var "RELAY_POLICY:$RELAY_POLICY" --env mine`, then `npx wrangler secret put ADMIT_SECRET --env mine`.

Paste `https://example.com` into Novadeck > **My own** (the domain, not a slot's), with the secret.
Each slot then gets its own `https://<slot>.example.com`, the origin it signs (§1.2).

### C. Node

The Node relay is the same protocol in one process: `ws` and Node 26, with every setting from the
environment (§1.12).

```sh
pnpm install --frozen-lockfile && pnpm -r build
MODE=owner ADMIT_SECRET='…' STATE_DIR=./state node node/src/main.ts   # listens on 127.0.0.1:8787
```

Put it behind a TLS proxy that passes WebSocket upgrades. Then pick a layout:

- **Single layout** (one slot): one hostname, for example `relay.example.com`. Leave `DOMAIN`
  unset, and set `ORIGIN=https://relay.example.com` if the proxy doesn't pass the original host.
  `STATE_DIR` keeps the binding across restarts.
- **Wildcard layout** (any number): `DOMAIN=example.com`, with a wildcard DNS record and a
  certificate for `*.example.com`.
- **Behind a proxy,** set `TRUST_PROXY=1` so the per-IP limit (`IP_RATE`) sees the client's address
  from `X-Forwarded-For`, and the host from `X-Forwarded-Host`.

Paste the proxy's public address into Novadeck > **My own**, with the secret:
`https://relay.example.com` for the single layout, `https://example.com` (the domain, not a slot's)
for the wildcard one. To try it on one machine without a proxy, run the wildcard layout on
`localhost` and use `http://localhost:8787`:

```sh
MODE=owner ADMIT_SECRET='…' DOMAIN=localhost ORIGIN='http://{slot}.localhost:8787' STATE_DIR=./state node node/src/main.ts
```

### After a suspected compromise: a new address (shared origins)

Computers sharing a slot share a phone origin. In a single layout (A or C),
even successive bindings share that origin, and a page left open there by a hacked computer's build can
outlast the cleanup (`SECURITY.md`). Give the relay a new address, so the phone starts on a clean
origin. On a wildcard relay (B or C), a fresh slot gives the pool a fresh origin.

1. **Set a new secret first** (§1.11). The hacked computer knows the old one, and with it could take
   the relay back.
2. **Serve the relay at a new address, and stop serving the old one.** While the old address still
   reaches the relay, a page left open there can still open guest sockets on it (neither guest path
   checks origin).
   - **Cloudflare (A), a new Worker** (no domain needed): `npx wrangler deploy --var "RELAY_POLICY:$RELAY_POLICY" --env="" --name
     <new name>`, then `npx wrangler secret put ADMIT_SECRET --env="" --name <new name>` (a secret
     belongs to one Worker; without it the new relay answers `503 unconfigured`), then remove the
     old one: `npx wrangler delete --env="" --name <old name>`. The new Worker has its own Durable
     Object and no binding, so the first host admitted takes it: skip step 3.
   - **Cloudflare (A), a custom domain on the same Worker** (a zone on your account, and a name with
     no DNS record yet): `npx wrangler deploy --var "RELAY_POLICY:$RELAY_POLICY" --env="" --name <that relay> --domain
     relay2.example.com`, then turn its `workers.dev` address off under **Domains & Routes** in the
     dashboard. Editing `routes` or `workers_dev` at the top level of `wrangler.jsonc` instead
     changes every relay you deploy from it.
   - **Node (C):** point a new hostname at the proxy, with its certificate, and drop the old one.
   - **Either build:** if you set `ORIGIN`, set it to the new address. The host signs the origin
     (§1.4), and a stale one gets `401 signature`.
3. **Take the relay over there.** The relay still stores which computer it serves, whatever address
   reaches it (the Durable Object's binding on Cloudflare, `STATE_DIR` on Node if set, §1.9), so a
   computer that isn't the bound one gets `403 not-this-relay` until it takes the relay over. In
   Novadeck, paste the new address into **My own** with the new secret, then take the relay over (a
   rebind, §1.9). That cuts off the computer it served before.
4. **Pair each phone again** at the new address: a phone holds no pin there, and it never reuses
   what the old origin kept.

---

# Contract 2: the channel (versions 1 and 2)

Status: **draft 1, 12-07.** Written by the client agent. Changes after it's sent go through the lead first. Design and reasons: Novadeck's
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

**The origin's bytes** are its RFC 6454 ASCII serialization, exactly what the page's
`location.origin` gives: lowercase scheme and host (punycode), the port only when it isn't the
scheme's default, no trailing slash. The host serializes its setting the same way and refuses one
that isn't an http(s) origin (a path, a query, credentials, another scheme). Vectors: `origins`.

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
The pin is written, durably, before a sign-in's code is sent on that connection: if the write
fails, the guest closes the connection instead, so a code is never spent for a device whose
computer the guest couldn't find again.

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
| `0x07` | **pins** (version 2 only) | `u8 n`, `u16 d`, `n` additions, `d` removals | no |

Anything else (unknown type, wrong length, bad flags, invalid UTF-8) closes `4006 protocol`.

**Which end sends what.** Guest → host: mode, data, credit, answer, close. Host → guest: data,
credit, keepalive, close, and pins on channel 2. A frame the receiving end doesn't take closes `4006 protocol`.

**A transport message that fails its tag** (forged, out of order, repeated or skipped: the nonces
must run on by one) closes `4006 protocol`. After a close frame is received, nothing more is read.

**Sealing happens when a frame is written to the socket, never when it's queued,** since Noise
messages must go out in order. Control frames (mode, credit, keepalive, answer, close) are written
at once, whatever the socket's `bufferedAmount`, and may come between the fragments of a data
message.

## 2.4 Mode

The guest's **first frame** names the mode. Anything else first: `4006 protocol`.
- **Host deadlines:** 10 s from dialing the data path to the relay's `ready`; 5 s from `ready` to
  Noise and the mode; then 5 s to authenticate (a wire proof, or bootstrap's `hello` or successful
  `sign-in`). Missing any: `4008 timeout`. A real guest sends its offer, Noise, mode and proof back
  to back.
- **Connections not yet authenticated:** at most 8 (host policy). An `open` past that closes the
  oldest such connection `4008 evicted`, passing over one whose `hello` or `sign-in` the host is
  handling while another can go; an authenticated connection is never closed for it. A connection
  still dialing counts.
- `wire`: the wire protocol runs over data messages; its `wire.handshake {token}` carries the proof
  (§2.8). `bootstrap`: §2.10.

## 2.5 Data messages

- **Fragmenting.** A message is sent as one or more data frames. The first carries `first`, the
  message's total length and its kind (text or binary); every fragment but the last carries `more`.
  An empty message is one first fragment with an empty chunk.
- **Reassembly.** In order. A non-first fragment with no message open, a first fragment while one
  is open, a kind that changes, a total that's exceeded or not reached by the last fragment, or an
  empty chunk in any fragment but the first: `4006 protocol`. Text must be valid UTF-8.
- **Limits** (checked on the first fragment): guest → host 256 KiB; host → guest **40 MiB**, a fixed
  part of version 1. The design's "snapshot size + 8 MiB" can't be known by the page, so it's fixed
  at its largest: the runner caps a snapshot at 32 MiB, and 32 + 8 = 40. A host keeps its per-
  connection budget at or under it. Over the limit: `4006 size`.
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
  it cuts fragments to fit. A remainder smaller than the next fragment's smallest size leaves it
  blocked: 19 bytes for a later fragment (2-byte header, 16-byte tag, one byte of chunk), 23 for a
  first fragment with data, 22 for an empty message.
- **No progress on send:** the deadline starts when queued data can't advance for lack of usable
  credit, resets when credit advances, and disarms when nothing waits. At 60 s: `4008 no-progress`.
- **Local buffer:** each end keeps its socket's `bufferedAmount` under 256 KiB, holding the rest in
  its own queue, and refills when frames arrive as well as on a timer.
- **Pacing (both ends):** each end counts every binary byte it writes over a sliding 10 s and keeps
  it, plus the message at hand, within `0.9 × (rate × 10 + burst)`: the relay's own rule (contract 1
  §1.5) with 10% off both terms. A sliding 10 s always covers the relay's whole-second window, so a
  paced end never trips `4006 rate`. Short bursts go at full speed; a sustained transfer averages
  `0.9 × (rate + burst / 10)`, in waves as old bytes leave the window. Control frames are counted but
  never held. The host takes rate and burst from its `ready`; the guest from `/version`, read once
  (contract 1's defaults if it can't be read).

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
- **Only a close frame is the other end's word.** A WebSocket close code is anyone's on the path to
  send, the relay's included. A guest treats `4002 revoked` / `signed-out` as unpaired (and a
  sign-out as heard) only from the host's close frame; the same code on the socket alone means
  reconnect, and the next proof gets the host's own answer. It never deletes a key or a pin on an
  unsigned close.
- The endpoints' own codes and reasons (contract 1 §1.8 form): `4001 device-limit`,
  `4002 revoked` / `4002 signed-out`, `4005 update-page` / `update-host` / `relay-limits`,
  `4006 protocol` / `handshake` / `size` / `budget retry=<s>`, `4008 heartbeat` / `no-progress` /
  `timeout` / `replaced` / `proof` / `evicted`, `1000` (closed on purpose; `1000 refused` after a
  refused attempt before binding), `1001 off` (the tunnel turned off).
- **The host's budgets:** a connection whose queued + in-flight bytes would pass its limit closes
  `4006 budget retry=5`; past the aggregate (256 MiB), the connection with the most queued bytes
  closes `4006 budget retry=30`.

## 2.10 Bootstrap (mode `bootstrap`)

Request and response, each **one binary data message**: `u32` header length, a UTF-8 JSON header
(at most 64 KiB), then a body (for `page.file`, `page.manifest` and `page.signed` answers). Every header has a numeric `id`;
an answer carries its request's `id`. Requests may overlap once the connection is bound; before
that, a guest sends one request and waits for its answer (see "One attempt before binding").

| Request (`op`) | Fields | Answer |
| --- | --- | --- |
| `hello` | `device`, `signature` (over `"bootstrap" || h`) | `{ok: true}` · `{refused: "unknown"}` · `{refused: "refused", words}` · `{refused: "bad-proof"}` |
| `sign-in` | `code`, `name`, `publicKey` (base64url, 65 bytes), `signature` (over `"sign-in" || h`), optional `replaces {device, signature}` | `{ok: true, device}` · `{refused: "bad-proof" \| "known-key" \| "code"}` · `{refused: "refused", words}` |
| `page.signed` | — | `{ok: true, size}` + UTF-8 JSON with base64 `statement`, `manifest`, and optional `signature`. Together their decoded bytes total at most 4 MiB. A legacy host answers `{refused: "unknown-op"}` and keeps the bound connection. |
| `page.manifest` | — | `{ok: true, size}` + the manifest's UTF-8 JSON as the body, at most 4 MiB (`size` is its length) · `{refused: "error"}` when larger · `{refused: "retired"}` after retirement |
| `page.file` | `path` | `{ok: true, size}` + the file's bytes as the body · `{refused: "not-found"}` |
| `sign-out` | — | `{ok: true}` once the computer has signed the device out (`{refused: "error"}` where it couldn't, then `1000 error`; one at a time), then the connection closes `4002 signed-out` |

A guest checks the whole manifest before fetching any file, and refuses one with more than 4096
files, more than 256 MiB in all, a file over 40 MiB less 64 KiB and 4 bytes (a file's answer is one
message), a path empty, over 1024 characters or listed twice, or a `sha256` that isn't 64 hex.

- **Sign-in checks, in order:** the proof (`bad-proof`); `replaces`, when sent: the named device is
  known, unrevoked, with no `via`, on this slot's origin, and signed the new key over this
  connection, else `bad-proof`; the key: a row whose full stored key matches, revoked or not
  (`known-key`); the code: spent, expired, cleared or unknown (`code`). So no refusal spends the code.
  A successful `replaces` retires the named device. A guest refused `bad-proof` with `replaces`
  drops its old key and signs in once more without it, with the same code.
- **Bootstrap connections are short:** an end closes one when the call that opened it is done
  (a sign-in, a `hello`, a build fetched, a sign-out). They count against the relay's pairs, so a
  host keeps at most 4 bound to one device (as many as wire, one per tab): binding a fifth closes
  that device's oldest `4008 replaced` (host policy).
- **One attempt before binding:** on a connection not yet bound, any answer but `hello`'s or
  `sign-in`'s `ok` (a refused `hello` or `sign-in`, `unbound`, `unknown-op`, `error`, or a second
  `hello` or `sign-in` while one is pending) is written, and then the host closes the connection
  `1000 refused`; it reads nothing more from it. A guest opens a new connection for its next
  attempt (as the library's does). A bound connection's refusals leave it open.
- On a signed build fetch, the SHA-256 of the statement bytes selects the build for all
  `page.file` requests on that connection. Each request names the manifest's logical path.
  An API 1 guest with an `onManifest` hook awaits it before requesting files. An old host's
  `unknown-op` passes `null` to the hook, so relay policy decides whether the guest may
  request the legacy manifest.
- **Binding:** only a connection bound to a device, by `hello` or a successful `sign-in`, may call
  `page.signed`, `page.manifest`, `page.file` or `sign-out` (else `{refused: "unbound"}`). A second `hello` or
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

`client/test/vectors/channel-v2.json` fixes two wire proofs from the same
device. A introduces B, then B removes A and introduces C. Each case includes
the responder key, both ephemerals and the nonce order in both directions.

`client/test/vectors/channel-v1.json`: fixed X25519 keys and ephemerals; two cases (offer, selection,
prologue, both handshake messages, `h`, sealed first frames each way); the tampered offer that must
fail; and the bytes each proof signs. Checked by the reference implementation and, independently,
by Python `noiseprotocol` (`client/test/interop/noise_vectors.py`).

## 2.13 Changes

**Channel 2.** A pool host can select 2 for an offer of [1, 2]. The same
prologue, handshake, proofs, heartbeat and credit limits apply. A durable device
revocation may answer bootstrap `hello` with `{id, refused:"revoked"}` on 2.
Version 1 keeps the ordinary refusal.

On 2, send one complete encrypted `pins` frame at successful device bind
before the bootstrap or wire success, then refresh it on changes. Count it
for pacing and relay receipts. Never send it in the other direction or on 1.
Each of 1–65 additions is a canonical, non-low-order 32-byte X25519 public
key and a 36-byte lowercase ASCII runner UUID (8-4-4-4-12). The first is the
Noise responder. Each of 0–1024 removals is a key with the same encoding.
Sort peers and removals separately by unsigned key bytes. Reject duplicates
(knock or UUID), overlap, wrong self, incorrect order, early frames and any
length other than `4 + 68n + 32d` with `4006 protocol`.

Stage the initial view until the matching authenticated bootstrap or wire
success. For wire require the same connection, device and server UUID.
Discard it on loss or refusal. Success without the initial view is a protocol
error. Atomically recheck the sender and device, apply removals before
additions, and remember removed keys for the life of the slot. Ignore stale
additions of removed keys. Omission leaves a pin unchanged. Never relabel a
live key or exceed the bounds on the durable union.

**12-09, from the security review's findings 4 and 5:** only the host's close frame is its word
(§2.9). A guest no longer treats a socket-level `4002` as unpaired or a sign-out as heard: the
relay's `4002 unknown-phone` is advice `not-this-relay`, any other unsigned `4002` is `reconnect`.

**12-09, from the security review's finding 7:** a host keeps at most 4 bootstrap connections bound
to one device, closing the oldest `4008 replaced` for a fifth (§2.10), so one device can't hold
every pair with them.

**12-09, from the security review's finding 6 (memory before checks):** both Noise messages are
exactly 48 bytes (an ephemeral key and the empty payload's tag), checked before any cryptography
(§2.2). A guest checks a build's manifest against its limits before fetching any file (§2.10).
Reassembly now holds one buffer per message, growing with what arrives (an implementation change,
not a protocol one).

**Draft 3** (12-09, from the security review's finding 1, the bootstrap flood): anyone with the host
key (an old QR, a revoked phone, a relay the computer used) can knock and finish Noise, so what a
connection can do before it authenticates is bounded: one `hello` or `sign-in` attempt per
connection, then `1000 refused` (§2.10); 5 s to the mode and 5 s more to the proof, down from 10 s
each, plus 10 s from the data dial to `ready`; and at most 8 unauthenticated connections, a new one
closing the oldest `4008 evicted` (§2.4).

**Draft 2** (12-07):
- `page.manifest`'s answer carries the manifest in the body, like `page.file`, capped at 4 MiB; the
  header is `{id, ok: true, size}`. A real build's manifest is ~95 KB, over the 64 KiB a header may
  be (found by the host agent's slice run). The header limit stays for real headers.
- Pacing is one rule for both ends, the relay's own 10 s window with a 10% margin (§2.6). The host's
  token bucket made a 20 MiB snapshot take ~3 s; the guest wasn't paced and tripped `4006 rate` on a
  sustained upload.
- From the critic's review: the origin's serialization, with vectors (§2.2); which end sends which
  frames, and tag failures (§2.3); empty later fragments refused (§2.5); the host → guest limit fixed
  at 40 MiB (§2.5); the blocking remainder said exactly (§2.6); `replaces` checked before the code,
  so a bad one spends nothing (§2.10); bootstrap connections short (§2.10).
- Noted, unchanged: `hello` answers `unknown` or `refused` before it can check the signature (no key
  to check it with). Ids are 128-bit and travel only inside Noise, so this tells an attacker little.
  The send no-progress deadline doesn't run while the local buffer is full; the heartbeat ends such
  a connection instead.
