# `@novadeck/link-client`: API, version 1

The channel library for the tunnel (design: Novadeck's `architecture/tunnel-design.md`, §2, §4, §6).
It has two roles:

| Role | Runs in | Import | Who uses it |
| --- | --- | --- | --- |
| **host** | Node 26, inside Novadeck's runner | `@novadeck/link-client/host` | `backend/runner/src/tunnel/` (pins the package) |
| **guest** | browsers, as `/client.js` | `@novadeck/link-client/guest` | the loader (bundles it as `/client.js`) and the app's tunnel transport (imports `/client.js`) |

Both share `@novadeck/link-client` (constants, close codes, byte helpers). Everything on the wire
below `ready` is contract 2 in `PROTOCOL.md`; this file is the code interface only.

Conventions:
- Keys and hashes are `Uint8Array`. Where text is needed it's base64url without padding (`b64u`).
- Nothing here logs. Events are reported through callbacks and carry no secrets (no codes,
  signatures, tokens, keys).
- Errors thrown are `LinkError` with a stable `kind` string (listed per call).

---

## Shared: `@novadeck/link-client`

```ts
export const channelVersions: readonly number[]      // guest offer and non-pool host default [1]
export const oldestSafeVersion: number                // 1

export const Close = {
  normal: 1000, away: 1001, offline: 4000, busy: 4001, unknownPhone: 4002, notThisRelay: 4003, replaced: 4004,
  update: 4005, limit: 4006, drained: 4007, lost: 4008,
} as const

/** What a page should do after a channel or relay socket closed (see "Ending" below). */
export type Advice =
  | "reconnect"        // 4008 / 1006 / transport loss: wait a random 0.5–3 s, then reconnect
  | "backoff"          // never opened, or 4001 busy: the normal backoff
  | "retry-after"      // 4006: wait `retryAfterMs`
  | "too-many-tabs"    // 4001 device-limit: say so, retry once a minute
  | "update-page"      // 4005, this side is too old
  | "update-host"      // 4005, the computer is too old
  | "unpaired"         // the computer's own 4002 (its close frame, inside the channel): pair again
  | "offline"          // 4000: "waiting for your computer"
  | "paused"           // 4007
  | "not-this-relay"   // 4003 (reason: "secret" | "unconfigured" | other); the relay's 4002 unknown-phone
  | "closed"           // 1000/1001: closed on purpose

export type Ending = {
  readonly code: number
  readonly reason: string
  readonly advice: Advice
  readonly retryAfterMs?: number
}
/** `signed`: the close came from the computer's close frame, read inside the channel. A socket's
 *  close code is anyone's on the path to send, the relay's included, so only a signed 4002 is
 *  `unpaired`. Unsigned, the relay's `4002 unknown-phone` (a knock this relay's computer doesn't
 *  hold) is `not-this-relay`, and any other 4002 is `reconnect`: the next proof gets the
 *  computer's own answer. Default false. */
export function adviseClose(code: number, reason: string, opened: boolean, signed?: boolean): Ending
/** A reason's detail word and its `key=value` words. */
export function parseReason(reason: string): { word: string; params: Map<string, string> }

export function b64u(bytes: Uint8Array): string             // base64url, no padding
export function fromB64u(text: string): Uint8Array | null   // null for anything else
export function deviceIdOf(publicKey: Uint8Array): string   // 22-char b64u device id (below)
```

Reasons follow contract 1 §1.8: a detail word, then `key=value` words; `retry=<s>` becomes
`retryAfterMs`. The library's own closes:
- `4008 heartbeat` (silence, or a nonce unanswered at 120 s), `4008 proof` (the host: a nonce
  answered with a bad signature; the guest: its key failed to sign an answer), `4008 no-progress`, `4008 timeout` (no `ready` within 10 s of the dial, or no Noise, mode or proof within its 5 s), `4008 evicted` (a newer unauthenticated connection took its place), `1000 refused` (a refused attempt before binding),
  `4008 replaced` (an older connection named by `replaces`, or a device's oldest bootstrap
  connection past 4);
- `4001 device-limit`;
- `4005 update-page` / `4005 update-host` (said from the guest's side), `4005 relay-limits` (the
  host refused the relay's `ready` limits, contract 1 §1.7: advice `not-this-relay`);
- `4006 size`, `4006 budget retry=<s>`, `4006 protocol` (a framing or credit violation),
  `4006 handshake` (Noise failed), `4006 error` (the host's `wire` callback threw);
- `4002 revoked` (`closeDevice`, which spares a connection whose `sign-out` is committing: it
  answers, then closes itself), `4002 signed-out` (after a bootstrap `sign-out`);
- `1000 aborted` (a `Waits.signal` fired), `1000` with no reason (`close()`), `1001 off`
  (`closeAll`'s default).

`opened` is false for a socket that never reached `ready` (a browser reports those as 1006 too).

---

## Guest role: `/client.js`

The loader bundles `@novadeck/link-client/guest` as `/client.js`. The app imports it with
`await import("/client.js")` and must check `apiVersion` first: a failed import, or an
`apiVersion` it doesn't know, means "this relay needs an update".

```ts
export const apiVersion: 1
export const channelVersions: readonly number[]

export function openGuest(options: GuestOptions): Promise<Guest>

/** What this browser holds for a slot and its origin, read without opening a guest or a
 *  connection: it answers where `openGuest` can't, for a slot with no pin. `origin` defaults to
 *  `location.origin`. Throws `storage` (never "nothing here" for a store it couldn't read) and
 *  `bad-link`. */
export function stored(options: { readonly slot: string; readonly origin?: string }): Promise<Stored>
export type Stored = {
  /** The slot's host key is pinned. */
  readonly pinned: boolean
  /** The origin's device, as `Guest.device()` gives it. */
  readonly device: Device | null
}

export type GuestOptions = {
  /** The slot, from the link's hostname, or in single-origin mode from the relay's `/version`. */
  readonly slot: string
  /** The slot's origin, which the channel binds. Default: `location.origin`. */
  readonly origin?: string
  /** Where `/r1/guest` lives. Default: `origin` with `wss:`. */
  readonly relayUrl?: string
  /** The link's host key (32 bytes, or its b64u from the `#t1.` fragment). A candidate only,
   *  until a handshake with it succeeds. Left out: the slot's pin is used. */
  readonly hostKey?: Uint8Array | string
  /** The relay's pair rate and burst (bytes/s, bytes), which the guest paces its uploads against
   *  (contract 1 §1.5, at 90% of `rate × 10 + burst` over a sliding 10 s). Left out: read once from
   *  `<origin>/version`, alongside the first knock; contract 1's defaults if that fails. */
  readonly pace?: { readonly rate: number; readonly burst: number }
}
```

`openGuest` opens the client's IndexedDB (`novadeck-link`, its own schema version) and checks the
pin. **Throws** `LinkError`:
- `pin-mismatch`: the slot has a pin and `hostKey` differs. The link is refused.
- `unpaired`: no `hostKey` and no pin.
- `storage`: IndexedDB can't be opened (private mode, blocked).
- `bad-link`: `origin` isn't an origin, or `hostKey` isn't a 32-byte key.

The pin is written by the library only after a Noise handshake with the candidate key succeeds
against this slot and origin. A failed knock or handshake leaves the pin as it was.

**The pin is on disk before a key is made or a code is spent.** `signIn` opens its connection
first, which writes the pin, and the write answers only once it's durable (an IndexedDB `strict`
transaction, as every write of the client's is). Only then does it make the device key, keep it as
pending, and send the code. If the pin can't be written, `signIn` closes the connection and throws
`storage`: no key was made and the code was never sent, so the computer registered nothing and the
same code is still good. Two things follow:
- a computer never holds a device this browser couldn't find its way back to;
- a sign-in keeps a key only once its slot's pin is on disk. A sign-in that never reached the
  computer (a wrong link, a computer that's away, a closed page) leaves no pending key, so a slot
  with no pin has nothing to settle. (Devices are kept per origin and pins per slot, so on a
  single-origin relay `stored` for another slot shows the origin's device with no pin.)

**Only the computer's own answer about a key drops it.** `hello` is refused about a key in three
ways: `unknown`, `refused` and `bad-proof`. Any other refusal (`error`, where the computer failed
while looking the key up or part-way through a sign-in) says nothing of the key, which the computer
may hold: the call throws `protocol` (`settle` answers `error`), and the pending key is kept, so
the same code again, or the next `settle`, asks once more.

```ts
export interface Guest {
  readonly slot: string
  readonly origin: string
  readonly hostKey: Uint8Array
  /** True once the host key is pinned for this slot. */
  readonly pinned: boolean

  /** This origin's device, if any. `pending` = a sign-in whose answer may have been lost. */
  device(): Promise<Device | null>

  /** Open `/r1/guest`, knock, and wait for `ready`. No timeout of its own: abort it with `signal`.
   *  Its states drive the "waiting for your computer" screen. */
  prepare(options?: Waits): Promise<Prepared>

  /** Connect in `wire` mode. Uses `prepared` if given (single use), else prepares itself.
   *  Settles a pending device first (see signIn). */
  connect(options?: { readonly prepared?: Prepared } & Waits): Promise<WireConnection>

  /** Pair this browser with a code from the link. */
  signIn(options: {
    readonly code: string
    readonly name: string
    readonly signal?: AbortSignal
    readonly onState?: (state: "connecting" | "waiting" | "ready") => void
  }): Promise<SignInResult>

  /** Settle a pending device without a code (after a reload mid sign-in): `hello` with it. It
   *  answers with one of four outcomes and throws no `LinkError` (see `Settled`). */
  settle(options?: Waits): Promise<Settled>

  /** Tell the computer to forget this device, then delete it here. Deletes it here even if the
   *  computer can't be reached (and says so). */
  signOut(options?: Waits): Promise<{ readonly told: boolean }>

  /** A `bootstrap` connection bound to this device by `hello`. The caller closes it when done:
   *  bootstrap connections are short (contract 2 §2.10). signIn, settle and fetchBuild open and
   *  close their own. */
  bootstrap(options?: { readonly prepared?: Prepared } & Waits): Promise<BootstrapSession>

  /** Fetch the computer's build: the manifest, then every file `have` doesn't already hold,
   *  each checked against the manifest's SHA-256. Resolves only when all are fetched and checked.
   *  The manifest is checked first, before any file is fetched: at most 4096 files and 256 MiB in
   *  all, each file at most 40 MiB less 64 KiB and 4 bytes (its answer is one message), with a path (at most 1024 characters, none twice) and a
   *  64-hex SHA-256; else `protocol`. */
  fetchBuild(options?: Waits & {
    readonly have?: (file: ManifestFile) => boolean | Promise<boolean>
    readonly onProgress?: (done: number, total: number) => void
    readonly onManifest?: (signed: SignedEnvelope | null) => void | Promise<void>
  }): Promise<Build>

  /** Delete this origin's device and pin (rebind cleanup). The loader deletes the rest. */
  forget(): Promise<void>
}

/** Delete client.js's whole database (`novadeck-link`) on this origin. client.js holds no
 *  IndexedDB handle across calls, and closes on `versionchange`, so it never blocks this. */
export function deleteStorage(): Promise<void>

/** Every call that may wait at the relay takes these: `onState` reports "connecting" | "waiting" |
 *  "ready" (so a paired page can open its cached app while the computer is away), `signal` aborts. */
export type Waits = {
  readonly signal?: AbortSignal | undefined
  readonly onState?: ((state: PrepareState) => void) | undefined
}
export type PrepareState = "connecting" | "waiting" | "ready"

export class LinkError extends Error { readonly kind: LinkErrorKind; readonly ending: Ending | undefined }
export type LinkErrorKind = "pin-mismatch" | "unpaired" | "storage" | "aborted" | "ended" | "handshake" | "bad-link" | "protocol"

export type Device = {
  readonly id: string                       // 22-char b64u, from SHA-256 of the 65-byte public key
  readonly state: "active" | "pending"
  readonly name: string
  readonly createdAt: number                // ms since epoch
}

export type Prepared = { readonly abort: () => void }   // opaque socket at `ready`

export type Settled =
  /** A device is active here. With a pending key, the computer was asked and knows it (a `hello`),
   *  and it's now the active one; or, beside an active key, the computer never got the pending
   *  one, so the active key stays as it was. With no pending key the active one is answered at
   *  once: `settle` doesn't ask the computer about it (`connect` and `bootstrap` do). */
  | { readonly outcome: "paired"; readonly device: Device }
  /** The computer answered, inside the channel, and doesn't take the pending key: it never got it
   *  (`unknown`), signed it out (`refused`), or couldn't check it (`bad-proof`). The key is dropped
   *  here; the pin stays. The computer's words aren't passed on. */
  | { readonly outcome: "rejected"; readonly reason: "unknown" | "refused" | "bad-proof" }
  /** The computer couldn't be reached, or the connection ended before its answer. The pending key
   *  is kept as it was: settle again later. */
  | { readonly outcome: "pending"; readonly ending: Ending }
  /** Nothing was learned, and what's stored is as it was. `kind` is a `LinkError`'s: `unpaired`
   *  (no device here at all, so nothing to settle), `storage`, `handshake`, `aborted`, `protocol`
   *  (the computer failed while looking the key up). */
  | { readonly outcome: "error"; readonly kind: LinkErrorKind; readonly ending?: Ending }

export type SignInResult =
  | { readonly ok: true; readonly device: Device }
  | { readonly ok: false; readonly reason: "code" }       // spent/expired/unknown: ask for a fresh code
  | { readonly ok: false; readonly reason: "known-key" }  // retried once already: ask for a fresh code
  | { readonly ok: false; readonly reason: "refused"; readonly words: string }  // the computer's words
  | { readonly ok: false; readonly reason: "bad-proof" }  // only a bug would cause it
```

What each `LinkError` kind means, and which calls throw it:

| Kind | Means | Thrown by |
| --- | --- | --- |
| `bad-link` | `origin` or `hostKey` is malformed | `openGuest` |
| `pin-mismatch` | the slot has a pin and the link's `hostKey` differs | `openGuest` |
| `unpaired` | no pin (`openGuest`); no device here; or the computer refused the pending device's `hello` (the pending key is dropped). Pair again. | `openGuest`, `connect`, `bootstrap`, `fetchBuild` |
| `storage` | IndexedDB failed, on open or on any read or write. From `signIn` it also means the pin couldn't be written, so the code wasn't sent. | every call but `prepare` and `settle` |
| `aborted` | the call's `signal` fired | `prepare`, `connect`, `signIn`, `bootstrap`, `fetchBuild` |
| `ended` | the socket or connection ended first; `.ending` says why and what to do. A pending device whose `hello` couldn't reach the computer is kept, and `connect`/`bootstrap` throw this with that Ending. | `prepare`, `connect`, `signIn`, `bootstrap`, `fetchBuild` |
| `handshake` | the Noise handshake failed: the relay paired this knock with a host that doesn't hold the key | `connect`, `signIn`, `bootstrap`, `fetchBuild` |
| `retired` | the host retired the legacy `page.manifest` operation | `fetchBuild`, `BootstrapSession.manifest` |
| `protocol` | the computer's answer broke contract 2, or said only that it failed (`error`): a `hello` refused other than `unknown`/`refused` (`bootstrap`), a pending key's `hello` or a `sign-in` refused other than in the ways contract 2 names (the pending key is kept), or a manifest or file that doesn't check out (`fetchBuild`). A malformed envelope closes the connection 4006 instead (`ended`). | `connect`, `signIn`, `bootstrap`, `fetchBuild` |

`settle` throws none of these: it answers. A computer that can't be reached is its `pending` (with
the Ending), and any other `LinkError` its `error`, with the kind. `stored` throws only `storage`
and `bad-link`. `signOut`
throws only `storage`: it deletes the device here whatever happens, and `told` says whether the
computer heard: true only for its `{ok}` answer, or its own close frame (inside the channel) saying
`signed-out` or `revoked`. A close on the socket alone never counts. `device` and `forget` throw
only `storage`.

A computer that was rebound to a new host key doesn't show up as `handshake`. While it's online,
the relay refuses the old key's knock with 4002 at once (`ended`, advice `not-this-relay`: the
relay's word, not the computer's, so nothing is deleted). While it's
offline, the relay can't tell: `waiting`, then 4000 `offline` after 10 minutes.

**`signIn` does the design's whole lost-answer order itself** (§2):
1. A pending key from an earlier try with the **same code** is tried with `hello` first (the same
   `verify` as `wire`); signed in → done; refused → the key is dropped. *Departs from the design,
   agreed 12-07:* the design tries `wire` here, but the library can't read the runner's
   `wire.handshake` answer, and `hello` goes through the same `verify`, so the outcome is the same.
2. Unknown → it redeems once more with the same key.
3. `known-key` for that key → back to 1, once; still not signed in → `known-key`.
4. `code` → the pending key is dropped; the next `signIn` (with a fresh code) makes a fresh key.

A **different** code always gets a fresh key, made once the connection is open and the pin is
written (above). If this origin already has an active device,
`signIn` sends `replaces` with it, and deletes the old one here once the new one is signed in.
Throws `LinkError` kinds: `aborted`, `ended` (with `.ending: Ending`), `handshake`, `storage`.

```ts
export interface WireConnection {
  /** Shaped like `@novadeck/wire`'s Channel: give it to the wire client as is.
   *  Text arrives as `string`, binary as `ArrayBuffer`. */
  readonly channel: WireChannel
  /** Put this in `wire.handshake {token}`. It proves the device key over this connection. */
  readonly token: string
  readonly deviceId: string
  readonly version: number
  /** Settles once, when the connection ends, with what to do next. */
  readonly ended: Promise<Ending>
}

export type WireChannel = {
  readonly open: boolean
  send(message: string | Uint8Array<ArrayBuffer>): void
  listen(receive: (data: unknown) => void): void
  readonly closed: Promise<void>
  close(): void
}
```

- The token is at most 200 characters, starts `k1.`, and is meaningful only on this connection.
- **`replaces` is automatic.** A `Guest` remembers its last wire connection. Once that one has
  ended, the next `connect()` names it, so the computer closes it first if it's still there.
  Keep one `Guest` per page.
- **The heartbeat is the library's,** answered from the message handler. The page does nothing.
- `channel.send` never throws for size. A message over 256 KiB (the host's receive limit) ends
  the connection with 4006.
- `channel.close()` sends an authenticated close (1000) and closes the socket.
- `connect` throws `LinkError` kinds: `unpaired` (no device, or the computer refused the pending
  one), `aborted`, `ended` (with `.ending`, also when a pending device couldn't reach the computer:
  it's kept), `handshake`, `storage`.
- The host's verdicts on a connection come **after** `connect` resolves, on `ended`: 4002
  `revoked`/`signed-out` (advice `unpaired` when it's the computer's close frame; a 4002 on the
  socket alone, which the relay could send, is `reconnect`), 4001 `device-limit` (`too-many-tabs`, a fifth tab),
  4008 `heartbeat`/`replaced`, and the rest. Read `ended`, not only `channel.closed`.

```ts
export interface BootstrapSession {
  readonly deviceId: string
  /** The computer's manifest, checked as `fetchBuild` says (limits, paths, hashes); else `protocol`. */
  manifest(): Promise<Manifest>
  /** Exact signed bytes as base64. null means this host answered unknown-op. */
  signed(): Promise<SignedEnvelope | null>
  file(path: string): Promise<Uint8Array>
  close(): void
  readonly ended: Promise<Ending>
}

export type Manifest = {
  readonly build: string                    // the build's id
  readonly files: readonly ManifestFile[]
  readonly viewerFrame?: string             // SHA-256 hex of viewer-frame.html, for /loader/viewer-frame/<hash>.html
}
export type ManifestFile = {
  readonly path: string                     // relative, e.g. "index.html", "assets/app-1a2b.js"
  readonly size: number
  readonly sha256: string                   // hex
  readonly headers: Readonly<Record<string, string>>  // as servePage would set them
}
export type SignedEnvelope = {
  readonly statement: string                // standard base64 of exact statement bytes
  readonly manifest: string                 // standard base64 of exact manifest bytes
  readonly signature?: string               // standard base64, optional for source builds
}
export type Build = {
  readonly signed?: SignedEnvelope
  readonly manifest: Manifest
  readonly files: ReadonlyMap<string, Uint8Array>     // only those fetched (not `have`)
}
```

With `onManifest`, `fetchBuild` first requests `page.signed`. The hook receives its exact bytes as
base64 and must resolve before any file is requested. A rejected hook stops the transfer. When the
host answers `unknown-op`, the hook receives `null` before the legacy manifest request, allowing the
loader to refuse that fallback under its relay policy. Other refusals and malformed signed answers
throw `protocol`. Without a hook, callers use `page.manifest` as before. A retired legacy operation
throws `LinkError` with kind `retired`. API version remains 1. The parsed signed manifest's `build`
field is the SHA-256 of the statement bytes, replacing any build claim in that manifest. The raw
signed bytes remain available in `Build.signed`.

The statement, manifest and optional signature together may contain at most 4 MiB of decoded bytes.
The signature is optional for source builds. The client preserves the envelope and leaves signature,
statement and relay-policy verification to the hook and worker.

The manifest's shape is the host's and the loader's to agree on; the library only requires
`files[].path`, `size` and `sha256`, and passes the rest through.

---

## Host role: `@novadeck/link-client/host` (Node 26)

**Sockets on Node: use `ws` with `closeTimeout: 2000`**, for the data dial (`wsDial`) and the
runner's own control socket. Node's global WebSocket, like `ws` with its defaults, reports a close
the relay passes on only when the TCP connection ends: measured under `wrangler dev`, ~10 s after
the close (7 ms on the Node relay). A 2 s `closeTimeout` bounds it at 2 s and keeps the real code,
which the runner's control socket needs (`1000 superseded`, `4004`, `retry=`).
(`client/test/loops/close-lag.ts`.)

The runner keeps the control socket (dial `/r1/host`, `ping` every 30 s, readmission, backoff,
`/r1/state`). The library gives it the admission header, and owns every data socket from the
`open` onwards.

### Keys, slot, knock, admission

```ts
export function generateSlotKey(): { secretKey: Uint8Array; publicKey: Uint8Array }   // Ed25519; secretKey = 32-byte seed
export function generateHostKey(): { secretKey: Uint8Array; publicKey: Uint8Array }   // X25519
export function slotOf(slotPublicKey: Uint8Array): string        // lowercase base32(SHA-256), 26 chars
export function knockOf(hostPublicKey: Uint8Array): Uint8Array   // SHA-256("novadeck-tunnel knock" || key)

/** The `Novadeck-Tunnel-Admit` header value (contract 1's layout), signed with the slot key. */
export function admissionHeader(options: AdmissionOptions): string
export type AdmissionOptions = {
  readonly protocol?: "r1" | "r2"          // default r1, signed format byte 1 or 2
  readonly slotKey: Uint8Array | { secretKey: Uint8Array; publicKey: Uint8Array }  // seed, or the pair
  readonly hostPublicKey: Uint8Array
  readonly origin: string                 // the slot's origin
  readonly instance: Uint8Array           // 16 random bytes per slot per run, stable across reconnects
  readonly minute: number                 // floor(relay-corrected unix ms / 60000)
  readonly secret?: Uint8Array | string   // owner mode; UTF-8 if a string
  readonly rebind?: { readonly expected: string | null }   // the new slot is always this slot
  readonly nonce?: Uint8Array             // 16 bytes; random when left out (tests pass one)
}
```

The layout is contract 1 §1.4, checked against `contract-tests/vectors/r1.json`. The runner keeps
the clock offset from `Novadeck-Tunnel-Time` / `/version`'s `time` and passes the corrected minute.

### The host

```ts
export function createHost(options: HostOptions): Host

export type HostOptions = {
  readonly hostKey: { secretKey: Uint8Array; publicKey: Uint8Array }
  readonly slot: string
  readonly origin: string                         // from the host's own setting, never the relay
  /** Where `/r1/data` lives, e.g. `wss://<slot>.novadeck.link/r1/data`. */
  readonly dataUrl: string
  /** Per connection: queued + in flight. Past it the connection closes (4006), as today.
   *  The runner passes its snapshot size + 8 MiB. */
  readonly maxSend: number
  /** Across all tunnel connections. Default 256 MiB. Past it, the connection with the most
   *  queued bytes closes with 4006 and a retry-after. */
  readonly aggregateBudget?: number
  /** Default 32. `open` answers `busy` at the cap. */
  readonly maxConnections?: number
  /** Connections not yet authenticated, at most. Default 8, at least 1. Past it, `open` closes
   *  the oldest such connection (4008 `evicted`) for the new one, passing over one whose `hello`
   *  or `sign-in` the runner is handling; an authenticated one is never closed. */
  readonly maxPending?: number
  readonly pool?: { readonly runnerId: string; pins(deviceId: string): PinSet }
  readonly versions?: readonly number[]           // default [1, 2] with pool, [1] otherwise
  readonly oldestSafe?: number                    // default oldestSafeVersion
  /** The data dial. **Node hosts: pass `wsDial(WebSocket)`** with `ws`'s class (below). Left out,
   *  Node's global WebSocket is used, which hears relay-passed closes late under Cloudflare. */
  readonly dial?: (url: string, headers: Record<string, string>) => WebSocketLike
  /** A wire connection, Noise done and mode read. Serve it (below). */
  readonly wire: (connection: HostWireConnection) => void
  readonly bootstrap: BootstrapHandlers
  readonly onEvent?: (event: HostEvent) => void
}

/** The documented dial for Node hosts: `ws` with a 2 s closeTimeout and no compression. */
export function wsDial(WebSocket: WsClass, closeTimeoutMs?: number): NonNullable<HostOptions["dial"]>
/** `ws`'s WebSocket class, as far as `wsDial` uses it (the library doesn't depend on `ws`). */
export type WsClass = new (url: string, options: { headers: Record<string, string>; closeTimeout: number; perMessageDeflate: boolean }) => unknown

export type PinSet = {
  readonly add: readonly { readonly runnerId: string; readonly hostKey: Uint8Array }[]
  readonly drop: readonly Uint8Array[]
}

export interface Host {
  /** The relay sent `open <token>`. `busy`: the runner sends `busy <token>` on its control
   *  socket. `dialing`: the library dials dataUrl with the token in the header. */
  open(pairToken: string): "dialing" | "busy"
  refreshPins(deviceId?: string): void
  fencePins(): void
  resumePins(): void
  /** Connections, by mode (and those still before their mode). */
  readonly count: { readonly wire: number; readonly bootstrap: number; readonly pending: number }
  /** End a device's connections (revocation path). Default 4002 "revoked". */
  closeDevice(deviceId: string, code?: number, reason?: string): void
  /** Tunnel off, machines off, "Forget every phone": every connection, default 1001. */
  closeAll(code?: number, reason?: string): void
}
```

**Pool hosts.** Match the admission format and data path to the control path.
With `pool`, the host can select channel 2. The shipped guest still offers 1.
Return a synchronous committed view of this device's enrolled machines with
this host first, plus every removed key in the slot. Use 32-byte X25519 public
keys and lowercase runner UUIDs. Sort peers and removals separately by raw key.
The host writes the initial control to the socket synchronously on bind,
before success. Only refreshes wait for buffer or pacing capacity. Invalid
snapshots and throws close that connection with `4006 error`.

Call `refreshPins` after enrolment or membership changes. Omit the device id to
refresh everyone. Before voting, call `fencePins` synchronously. It cancels
unsent refreshes, including those waiting for socket or pacing capacity. A
frame handed to the socket has been sent. New channel 2 binds close with
`1001 off`. Established data, heartbeats and revocations continue. Restore the
fence before opening after restart. Only after durable commit or abort call
`resumePins` to refresh all survivors. The fence has no timeout.

**Lifecycle the library enforces itself**, per connection: 10 s from the data dial to the relay's
`ready`; 5 s from `ready` to Noise and the mode; 5 s more to the wire proof (`bind`) or bootstrap
`sign-in`/`hello`. Before binding, a bootstrap connection gets one attempt: any refusal is
answered and the connection closes (`1000 refused`), so before it authenticates a connection costs at most two
signature checks (a sign-in's and its `replaces`') and two handler calls (`device` for `replaces`,
then `signIn`). Then the heartbeat
(20 s beat on one slot-wide timer, a nonce every fifth tick, 120 s answer deadline, 60 s
silence: 4008 `heartbeat`). The nonce count starts at authentication, and a nonce goes on every
fifth tick counted from the last one sent, with one outstanding at a time: a fifth tick that comes
before the answer sends a plain keepalive, and the next nonce waits for the next fifth tick after
the answer. A bootstrap session held open beats the same way. At most 4 wire
connections per device (4001 `device-limit`, never displacing a live one); bootstrap connections
don't count toward that. At most 4 bound bootstrap connections per device: binding a fifth closes
that device's oldest (4008 `replaced`). `replaces` closes only the named connection of the same
device (4008 `replaced`), and a name the host doesn't know closes nothing. Credit, the window, pacing below the relay's `ready` rate and burst, the
no-progress deadline, and receipts. A relay whose `ready` names an unacked cap under 2.5 MiB is
refused with `4005 relay-limits`, as is one whose `ready` lacks `cap`, `rate` or `burst`
(event `relay-limits`; contract 1 draft 2, §1.7).

### Wire connections

```ts
export interface HostWireConnection {
  /** `@novadeck/wire`'s Channel shape: pass it to `serveChannel`. Messages arrive as `string` or
   *  `ArrayBuffer`. `send` charges the budgets at once and never blocks. */
  readonly channel: Channel
  readonly handshakeHash: Uint8Array
  readonly version: number
  /** Check a `k1.` token's proof over this connection against a device's stored public key
   *  (65 bytes). Pure: no state changes. */
  checkToken(token: string, publicKeyFor: (deviceId: string) => Uint8Array | undefined): KeyProof | null
  /** Bind the proven device: starts the heartbeat with its key, applies `replaces` and the
   *  per-device limit. False: refused with 4001 `device-limit` (the connection is closing), or the
   *  connection has ended, or it's already bound to a different device or key.
   *  Idempotent for the same device. Synchronous, so it fits inside `verify`. */
  bind(proof: KeyProof): boolean
  close(code?: number, reason?: string): void
}

export type KeyProof = { readonly deviceId: string; readonly publicKey: Uint8Array; readonly replaces?: Uint8Array }
export function parseKeyToken(token: string): { deviceId: string; signature: Uint8Array; replaces?: Uint8Array } | null
```

The runner's `verify`, roughly:

```ts
wire: (connection) => serveChannel(runner.sessions, connection.channel, {
  origin, maxCalls, terminate: () => connection.close(),
  verify: (token) => {
    const proof = token === undefined ? null : connection.checkToken(token, (id) => keyRow(id)?.publicKey)
    if (proof === null) return false                            // unknown input → false; never `true`
    const verdict = runner.device(proof.deviceId, { origin })   // revoked, expired, origin, last seen, words
    if (refused(verdict)) return verdict
    return connection.bind(proof) ? verdict : { refused: "too many Novadeck tabs are open on this phone" }
  },
})
```

Until `bind` succeeds the heartbeat doesn't run, and the 5 s proof deadline does.

### Bootstrap connections

```ts
export type BootstrapHandlers = {
  /** `hello` and the lost-answer check: the device's current record. The library checks the
   *  signature against `publicKey`. */
  device(deviceId: string): DeviceAnswer | Promise<DeviceAnswer>
  /** The proof is checked before this is called, and so is `replaces`' signature: the library
   *  looks the old device up with `device()` and refuses `bad-proof` (spending nothing) when it's
   *  unknown, refused or didn't sign. The runner checks, in order: `known-key` (a device with this
   *  id already exists, revoked or not), its own `replaces` conditions (no `via`, this slot's
   *  origin; else `bad-proof`), the code (`code`), then whether it has room (`refused` with its
   *  words). `known-key` comes first so that a retried sign-in whose first answer was lost, and
   *  whose old device that sign-in has since revoked, is told `known-key` and not `bad-proof`.
   *  No refusal may spend the code. */
  signIn(request: SignInRequest): SignInAnswer | Promise<SignInAnswer>
  manifest(deviceId: string): Manifest | { refused: "retired" } | Promise<Manifest | { refused: "retired" }>
  signed?(deviceId: string): SignedBuild | Promise<SignedBuild>
  /** Real paths, no hidden files: the runner's own file serving. Undefined → not found. */
  file(deviceId: string, path: string, buildId?: string): Uint8Array | undefined | Promise<Uint8Array | undefined>
  /** Revoke this device, committed by the time it returns: only then does the library answer
   *  `ok`, the computer's word in the channel that the device is out, and close this connection
   *  with 4002 `signed-out` once that's written. A throw answers `{refused: "error"}` and closes
   *  the connection `1000 error` (the device may be out all the same). The runner
   *  ends the device's other connections with `closeDevice`, which leaves this one to answer. */
  signOut(deviceId: string): void | Promise<void>
}

export type SignedBuild = {
  readonly statement: Uint8Array
  readonly manifest: Uint8Array
  readonly signature?: Uint8Array
}

export type DeviceAnswer =
  | { readonly publicKey: Uint8Array }                       // known and usable
  | { readonly refused: "unknown" }                          // no row for this id
  | { readonly refused: "revoked" }                          // durable revoke, ordinary refusal on channel 1
  | { readonly refused: "refused"; readonly words: string }  // revoked, expired, wrong origin…

export type SignInRequest = {
  readonly code: string
  readonly name: string
  readonly deviceId: string
  readonly publicKey: Uint8Array                             // 65 bytes, SEC1 uncompressed
  readonly replaces?: {
    readonly deviceId: string
    /** The old device's key, as `device()` gave it; its signature is already checked. */
    readonly publicKey: Uint8Array
    /** Kept for older callers: true for exactly that key. */
    readonly checkReplaces: (oldPublicKey: Uint8Array) => boolean
  }
}
export type SignInAnswer =
  | { readonly ok: true }
  | { readonly refused: "known-key" | "code" | "bad-proof" }
  | { readonly refused: "refused"; readonly words: string }
```

For `page.signed`, the host library takes one snapshot per bootstrap connection and computes the
build id as SHA-256 of the statement bytes. Later `page.file` calls pass that id as the handler's
third argument, so the runner can keep serving the selected build if its current folder changes.
A connection using the legacy manifest passes `undefined`. Omitting `signed` answers `unknown-op`
and keeps the bound connection open. The raw-byte bound is checked before base64 encoding.


Only a connection bound by `hello` or a successful `sign-in` reaches `manifest`, `file` and
`signOut`; the library refuses the rest.

### Events

```ts
export type HostEvent =
  | { type: "opened"; id: number; mode: "wire" | "bootstrap"; version: number }
  | { type: "bound"; id: number; deviceId: string }
  | { type: "closed"; id: number; code: number; reason: string; by: "host" | "guest" | "relay" }
  | { type: "relay-limits"; cap: number; rate: number; burst: number }    // "this relay's limits are too tight"
  | { type: "dial-failed"; id: number }
```

---

## What the host side needs from the runner

- The host key and slot key (store, migration), the slot, the slot's origin, and the data URL.
- `maxSend`: its snapshot size + 8 MiB (the library caps it at 40 MiB, the guest's fixed limit; contract 2 §2.5).
- For wire: `serveChannel` as above, with a key-row lookup and `runner.device` record checks.
- For bootstrap: `device`, `signIn` (the shared sign-in core), `manifest`, `file`, `signOut`.
- Revocation calls `host.closeDevice(id)`; turning off calls `host.closeAll()`.
- The control socket: send `busy <token>` when `open` answers `busy`.

## Tests and other runtimes

Options the page and the runner leave out, for tests (a virtual clock, a simulated relay) and for
runtimes without IndexedDB or a global WebSocket:

```ts
// GuestOptions, beyond the above:
readonly storage?: GuestStorage                       // default: IndexedDB (`novadeck-link`)
readonly clock?: Clock                                // default: Date.now and setTimeout
readonly webSocket?: (url: string) => WebSocketLike   // default: the global WebSocket
readonly versions?: readonly number[]                 // default: channelVersions
readonly oldestSafe?: number                          // default: oldestSafeVersion
readonly maxReceive?: number                          // default: 40 MiB, a wire message from the host

// HostOptions, beyond the above:
readonly clock?: Clock

// From the guest entry (Clock and WebSocketLike from the host entry too):
export function memoryStorage(): GuestStorage         // pins and devices in memory
export interface GuestStorage {                       // pins per slot, device records per origin
  getPin(slot: string): Promise<PinRecord | undefined>
  setPin(record: PinRecord): Promise<void>
  deletePin(slot: string): Promise<void>
  devices(origin: string): Promise<DeviceRecord[]>
  putDevice(record: DeviceRecord): Promise<void>
  deleteDevice(id: string): Promise<void>
}

export type PinRecord = { readonly slot: string; readonly hostKey: Uint8Array; readonly pinnedAt: number }
export type DeviceRecord = {
  readonly id: string
  readonly origin: string
  readonly state: "active" | "pending"
  readonly name: string
  readonly createdAt: number
  readonly publicKey: Uint8Array
  readonly privateKey: CryptoKey                      // non-extractable ECDSA P-256
  readonly codeHash?: Uint8Array                      // SHA-256 of the code a pending key was made for
}

export type Clock = { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(timer: unknown): void }
export type WebSocketLike = {                         // what the browser's and `ws`'s WebSocket share
  readonly readyState: number
  binaryType: string
  readonly bufferedAmount: number
  send(data: string | Uint8Array<ArrayBuffer>): void
  close(code?: number, reason?: string): void
  addEventListener(type: "open", listener: () => void): void
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void
  addEventListener(type: "error", listener: () => void): void
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void
}
```

`GuestStorage`'s records hold a non-extractable `CryptoKey`; a custom store must keep it as is.

## Versioning

`apiVersion` (guest) changes only on a breaking change to this file. Additions keep it.

One change to an existing call kept version 1 (12-11): `settle` answered `Device | null` before,
with null for a refusal, an unreachable computer and nothing to settle alike. Its only caller is
the loader, which the relay serves from the same build as `/client.js`; the app never called it,
and takes only version 1, so a new version would have turned every released app away for a call it
doesn't make. `stored`, and the pin's write before a code is spent, came with it as additions.
The channel's own version (`channelVersions`) is negotiated on the wire (contract 2), separately.

The package's own version (`package.json`) is semver, and a release is a `client-v<version>` tag on
main: the "Publish client" workflow tests the packed tarball and attaches that file, with a
`SHA256SUMS` file, to the tag's GitHub Release. It isn't published to npm (README.md, install).
