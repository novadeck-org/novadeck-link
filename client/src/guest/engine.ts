// SPDX-License-Identifier: GPL-3.0-or-later
// The guest role, bundled as /client.js: the device key, the pin, prepare/connect/signIn/
// signOut/fetchBuild, and the guest's side of the heartbeat.

import { sha256 } from "@noble/hashes/sha2.js"

import { b64u, equal, fromB64u, fromUtf8, hex, own, utf8, type Bytes } from "../bytes.ts"
import { decodeEnvelope, encodeEnvelope } from "../bootstrap.ts"
import { decodeSigned, type SignedEnvelope } from "../signed.ts"
import { SecureChannel, type ChannelEnd } from "../channel.ts"
import { adviseClose, parseReason, type Ending } from "../close.ts"
import { Close, guest as policy, manifestMax } from "../constants.ts"
import { encodeAnswer, encodeMode, type ModeName } from "../frames.ts"
import { HandshakeError, initiate } from "../handshake.ts"
import { serializeOrigin } from "../negotiate.ts"
import { decodePins, hostId } from "../pins.ts"
import { Admission } from "./admission.ts"
import { discover, type Route } from "./discover.ts"
import {
  againMessage,
  bootstrapMessage,
  deviceIdOf,
  encodeToken,
  replacesMessage,
  signInMessage,
  wireMessage,
} from "../proofs.ts"
import { Pacer, type RelayRate } from "../pace.ts"
import { parseReady, realClock, RelaySocket, type Clock, type Timer, type WebSocketLike } from "../relay.ts"
import { LinkError, type LinkErrorKind } from "./error.ts"
import { Vault, otherDevice, snapshot } from "./vault.ts"
import { invalidate, type DeviceRow } from "./pin-store.ts"
import { deleteStorage as clear, memoryStorage, type DeviceRecord, type GuestStorage } from "./store.ts"

export type { SignedEnvelope } from "../signed.ts"
export { adviseClose, type Advice, type Ending } from "../close.ts"
export { Close } from "../constants.ts"
export { memoryStorage, type DeviceRecord, type GuestStorage, type PinRecord } from "./store.ts"
export const deleteStorage = async () => { await clear(); invalidate() }
export type { Clock, WebSocketLike } from "../relay.ts"

export const channelVersions = [2] as const

/** Published defaults for a test socket without discovery. */
const defaultRelayRate: RelayRate = { rate: 8 * 1024 * 1024, burst: 4 * 1024 * 1024 }


export { LinkError, type LinkErrorKind } from "./error.ts"

export type GuestOptions = {
  readonly slot: string
  readonly origin?: string
  readonly relayUrl?: string
  readonly hostKey?: Uint8Array | string
  /** The relay's pair rate and burst (bytes/s, bytes), which this end paces its uploads against.
   *  Default: read from `<origin>/version` before dialing. */
  readonly pace?: RelayRate
  /** Tests only. */
  readonly storage?: GuestStorage
  readonly clock?: Clock
  readonly webSocket?: (url: string) => WebSocketLike
  readonly versions?: readonly number[]
  readonly oldestSafe?: number
  /** The largest message accepted from the host on a wire connection. */
  readonly maxReceive?: number
}

export type Device = {
  readonly id: string
  readonly state: "active" | "pending"
  readonly name: string
  readonly createdAt: number
}

export type PrepareState = "connecting" | "waiting" | "ready"
/** How long-running calls report the relay wait, and how they are cancelled. */
export type Waits = {
  readonly signal?: AbortSignal | undefined
  readonly onState?: ((state: PrepareState) => void) | undefined
}
export type Prepared = { readonly abort: () => void }

/** How a pending device stands with its computer, as `settle()` found it. */
export type Settled =
  /** The computer knows this device: it's active here now. */
  | { readonly outcome: "paired"; readonly device: Device }
  /** The computer answered, and doesn't take the pending key: it's dropped here. */
  | { readonly outcome: "rejected"; readonly reason: "unknown" | "refused" | "bad-proof" }
  /** The computer couldn't be reached: the pending key is kept for the next try. */
  | { readonly outcome: "pending"; readonly ending: Ending }
  /** Nothing was learned (`kind` is the `LinkError`'s): what's stored is as it was. */
  | { readonly outcome: "error"; readonly kind: LinkErrorKind; readonly ending?: Ending }

/** What this browser holds for a slot and its origin, read without opening a guest. */
export type Stored = { readonly pinned: boolean; readonly device: Device | null }

export type SignInResult =
  | { readonly ok: true; readonly device: Device }
  | { readonly ok: false; readonly reason: "code" }
  | { readonly ok: false; readonly reason: "known-key" }
  | { readonly ok: false; readonly reason: "refused"; readonly words: string }
  | { readonly ok: false; readonly reason: "bad-proof" }

export type WireChannel = {
  readonly open: boolean
  send(message: string | Uint8Array<ArrayBuffer>): void
  listen(receive: (data: unknown) => void): void
  readonly closed: Promise<void>
  close(): void
}

export interface WireConnection {
  readonly channel: WireChannel
  readonly token: string
  readonly deviceId: string
  readonly version: number
  readonly ended: Promise<Ending>
}

export type ManifestFile = {
  readonly path: string
  readonly size: number
  readonly sha256: string
  readonly headers: Readonly<Record<string, string>>
}
export type Manifest = {
  readonly build: string
  readonly files: readonly ManifestFile[]
  readonly viewerFrame?: string
  readonly [key: string]: unknown
}
export type Build = { readonly manifest: Manifest; readonly signed?: SignedEnvelope; readonly files: ReadonlyMap<string, Uint8Array> }

export interface BootstrapSession {
  readonly deviceId: string
  manifest(): Promise<Manifest>
  signed(): Promise<SignedEnvelope | null>
  file(path: string): Promise<Uint8Array>
  close(): void
  readonly ended: Promise<Ending>
}

export interface Guest {
  readonly slot: string
  readonly origin: string
  readonly hostKey: Uint8Array
  readonly pinned: boolean
  device(): Promise<Device | null>
  prepare(options?: Waits): Promise<Prepared>
  connect(options?: { readonly prepared?: Prepared } & Waits): Promise<WireConnection>
  signIn(options: {
    readonly code: string
    readonly name: string
    readonly signal?: AbortSignal
    readonly onState?: (state: PrepareState) => void
  }): Promise<SignInResult>
  settle(options?: Waits): Promise<Settled>
  signOut(options?: Waits): Promise<{ readonly told: boolean }>
  bootstrap(options?: { readonly prepared?: Prepared } & Waits): Promise<BootstrapSession>
  fetchBuild(options?: Waits & {
    readonly have?: (file: ManifestFile) => boolean | Promise<boolean>
    readonly onProgress?: (done: number, total: number) => void
    readonly onManifest?: (signed: SignedEnvelope | null) => void | Promise<void>
  }): Promise<Build>
  forget(options?: { onlyIfUnpaired?: boolean }): Promise<void>
}

export const decodeHostKey = (key: Uint8Array | string): Bytes => {
  const bytes = typeof key === "string" ? fromB64u(key) : own(key)
  if (bytes === null || bytes.length !== 32) throw new LinkError("bad-link")
  return bytes
}

const publicDevice = (r: DeviceRecord): Device => ({ id: r.id, state: r.state, name: r.name, createdAt: r.createdAt })

/** The newest active and the newest pending device among an origin's records. */
const newestOf = (all: readonly DeviceRecord[]): { active: DeviceRecord | undefined; pending: DeviceRecord | undefined } => {
  const newest = (state: "active" | "pending") => all.filter((d) => d.state === state).sort((a, b) => b.createdAt - a.createdAt)[0]
  return { active: newest("active"), pending: newest("pending") }
}

const sign = async (key: CryptoKey, message: Uint8Array): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, message as Bytes))

const makeKey = async (): Promise<{ publicKey: Bytes; privateKey: CryptoKey }> => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  return { publicKey, privateKey: pair.privateKey }
}

// Injected storage and version overrides are private to the protocol simulator.
export const openTestGuest = async (options: GuestOptions): Promise<Guest> => {
  const origin = serializeOrigin(options.origin ?? globalThis.location.origin)
  if (origin === null) throw new LinkError("bad-link")
  const storage = options.storage ?? memoryStorage()
  const candidate = options.hostKey === undefined ? null : decodeHostKey(options.hostKey)
  let pin: Awaited<ReturnType<GuestStorage["getPin"]>>
  try {
    pin = await storage.getPin(options.slot)
  } catch {
    throw new LinkError("storage")
  }
  if (pin && candidate && !equal(pin.hostKey, candidate)) throw new LinkError("pin-mismatch")
  const hostKey = pin ? own(pin.hostKey) : candidate
  if (hostKey === null) throw new LinkError("unpaired")
  return new GuestImpl(options, origin, storage, hostKey, pin !== undefined)
}

/** What's stored for `slot` and its origin: whether the slot's host key is pinned, and the origin's
 *  device (`pending` = a sign-in that hasn't settled). It opens no guest and no connection, so it
 *  answers where `openGuest` can't: a slot with no pin. A store that can't be read is
 *  `LinkError("storage")`, never "nothing here". */
export const stored = async (options: { readonly slot: string; readonly origin?: string }): Promise<Stored> => {
  const given = options.origin ?? globalThis.location?.origin
  const origin = given && serializeOrigin(given)
  if (!origin) throw new LinkError("bad-link")
  const state = await snapshot(options.slot, origin)
  const device = state ? state.active ?? state.pending : await otherDevice(origin)
  return { pinned: !!state, device: device ? publicDevice(device) : null }
}

export const testStored = async (options: { readonly slot: string; readonly origin?: string; readonly storage: GuestStorage }): Promise<Stored> => {
  const given = options.origin ?? globalThis.location?.origin
  const origin = given && serializeOrigin(given)
  if (!origin) throw new LinkError("bad-link")
  const storage = guarded(options.storage)
  const pin = await storage.getPin(options.slot)
  const { active, pending } = newestOf(await storage.devices(origin))
  const record = active ?? pending
  return { pinned: pin !== undefined, device: record ? publicDevice(record) : null }
}

/** The storage as the guest uses it: any failure, read or write, is `LinkError("storage")`. */
const guarded = (storage: GuestStorage): GuestStorage => {
  const wrap =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      Promise.resolve()
        .then(() => call(...args))
        .catch(() => {
          throw new LinkError("storage")
        })
  return {
    getPin: wrap((slot) => storage.getPin(slot)),
    setPin: wrap((record) => storage.setPin(record)),
    deletePin: wrap((slot) => storage.deletePin(slot)),
    devices: wrap((origin) => storage.devices(origin)),
    putDevice: wrap((record) => storage.putDevice(record)),
    deleteDevice: wrap((id) => storage.deleteDevice(id)),
  }
}

type Connection = {
  readonly secure: SecureChannel
  admission?: Admission
  readonly route: Route
  readonly handshakeHash: Bytes
  readonly version: number
  readonly ended: Promise<Ending>
  /** The key the heartbeat's nonces are answered with, once known. */
  signer: DeviceRow | null
  onMessage: (data: string | ArrayBuffer) => void
}

export class GuestImpl implements Guest {
  readonly slot: string
  readonly origin: string
  readonly #hostKey: Bytes
  #pinned: boolean
  readonly #o: GuestOptions
  readonly #simulation: GuestStorage | undefined
  get #storage() {
    if (!this.#simulation) throw new LinkError("storage")
    return this.#simulation
  }
  readonly #vault: Vault | undefined
  readonly #clock: Clock
  readonly id: string
  /** This page's last wire connection, named by `replaces` once it has ended. */
  #lastWire: { handshakeHash: Bytes; ended: boolean } | null = null

  constructor(options: GuestOptions, origin: string, store: GuestStorage | Vault, hostKey: Bytes, pinned: boolean) {
    this.#vault = store instanceof Vault ? store : undefined
    this.#o = options
    this.slot = options.slot
    this.origin = origin
    this.#hostKey = hostKey
    this.#pinned = pinned
    this.#simulation = store instanceof Vault ? undefined : guarded(store)
    this.#clock = options.clock ?? realClock
    this.id = hostId(hostKey)
  }

  get hostKey(): Bytes { return own(this.#hostKey) }

  get pinned(): boolean {
    return this.#pinned
  }

  async #records(): Promise<{ active?: DeviceRow | undefined; pending?: DeviceRow | undefined }> {
    if (this.#vault) return this.#vault.records()
    return newestOf(await this.#storage.devices(this.origin))
  }

  async #remove(record: DeviceRow, reason: "unknown" | "refused" | "bad-proof" | "redemption" = "refused"): Promise<void> {
    if (this.#vault) await this.#vault.remove(record, reason === "bad-proof" ? "refused" : reason)
    else await this.#storage.deleteDevice(record.id)
  }

  async device(): Promise<Device | null> {
    const { active, pending } = await this.#records()
    const record = active ?? pending
    return record ? publicDevice(record) : null
  }

  async prepare(options: Waits = {}): Promise<PreparedImpl> {
    await this.#vault?.check()
    const route: Route = this.#o.webSocket && !this.#vault
      ? { protocol: "r1", maxHosts: 1, rate: this.#o.pace ?? defaultRelayRate }
      : await discover(this.origin, this.slot, options.signal)
    return this.dial(route, options)
  }

  async dial(route: Route, options: Waits, choices?: GuestImpl[]): Promise<PreparedImpl> {
    const { signal, onState } = options
    const peers = choices ?? [this]
    const ids = peers.map(peer => peer.id)
    const r2 = route.protocol === "r2"
    const url = (this.#vault ? undefined : this.#o.relayUrl)?.replace(/\/r[12]\/guest$/, "/" + route.protocol + "/guest") ??
      this.origin.replace(/^http/, "ws") + "/" + route.protocol + "/guest"
    await this.#vault?.check()
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new LinkError("aborted"))
      let ws: WebSocketLike
      try {
        ws = this.#o.webSocket ? this.#o.webSocket(url) : (new WebSocket(url) as unknown as WebSocketLike)
      } catch {
        return reject(new LinkError("ended", adviseClose(1006, "", false)))
      }
      const socket = new RelaySocket(ws)
      let settled = false
      let owner = this as GuestImpl
      const prepared: PreparedImpl = { get owner() { return owner }, socket, route, abort: () => socket.close(Close.normal, "aborted") }
      if (this.#vault) {
        const stop = this.#vault.watch(() => {
          void owner.#vault!.check(prepared.connection?.signer ?? undefined).catch(() => {
            if (prepared.connection) prepared.connection.secure.close(Close.normal, "removed")
            else socket.close(Close.normal, "removed")
          })
        })
        socket.onClose(stop)
      }
      const fail = (error: unknown) => {
        if (!settled) {
          settled = true
          signal?.removeEventListener("abort", onAbort)
          reject(error)
        }
        prepared.abort()
      }
      const onAbort = () => fail(new LinkError("aborted"))
      signal?.addEventListener("abort", onAbort, { once: true })
      onState?.("connecting")
      socket.onOpen(() => {
        const knock = () => socket.sendText(!r2 ? "knock " + this.id : choices ? "open any " + ids.join(" ") : "open " + this.id)
        if (!this.#vault) return knock()
        void this.#vault.check(undefined, knock, undefined, ids).catch(fail)
      })
      socket.onText(text => {
        if (settled || socket.closed) return
        if (text === "waiting") return onState?.("waiting")
        if (!text.startsWith("ready")) return
        const selected = r2 ? peers.find(peer => text === "ready host=" + peer.id) : parseReady(text) ? this : undefined
        if (!selected) {
          settled = true
          signal?.removeEventListener("abort", onAbort)
          socket.close(Close.limit, "protocol")
          return reject(new LinkError("protocol"))
        }
        owner = selected
        socket.markReady(r2)
        settled = true
        signal?.removeEventListener("abort", onAbort)
        onState?.("ready")
        resolve(prepared)
      })
      socket.onClose(closed => {
        if (!settled) fail(new LinkError("ended", adviseClose(closed.code, closed.reason, closed.opened)))
      })
    })
  }

  async #establish(prepared: Prepared | undefined, mode: ModeName, waits: Waits, maxReceive: number): Promise<Connection> {
    const signal = waits.signal
    const ready = (prepared ?? (await this.prepare(waits))) as PreparedImpl
    if (ready.owner !== this || ready.used) throw new LinkError("protocol")
    ready.used = true
    if (this.#vault) {
      try { await this.#vault.check() }
      catch (error) { ready.abort(); throw error }
    }
    const socket = ready.socket
    if (!socket.ready || socket.closed) throw new LinkError("ended", adviseClose(socket.closed?.code ?? 1006, socket.closed?.reason ?? "", true))
    const onAbort = () => socket.close(Close.normal, "aborted")
    signal?.addEventListener("abort", onAbort, { once: true })
    const rate = this.#o.pace ?? ready.route.rate
    if (signal?.aborted) { ready.abort(); throw new LinkError("aborted") }
    let established
    try {
      established = await initiate(socket, {
        hostKey: this.hostKey,
        slot: this.slot,
        origin: this.origin,
        versions: this.#vault ? channelVersions : this.#o.versions ?? channelVersions,
        oldestSafe: this.#vault ? 2 : this.#o.oldestSafe ?? 2,
        clock: this.#clock,
        timeoutMs: 10_000,
      })
    } catch (error) {
      if (signal?.aborted) throw new LinkError("aborted")
      if (error instanceof HandshakeError) {
        if (error.kind === "handshake") throw new LinkError("handshake")
        if (error.kind === "update-host" || error.kind === "update-page") {
          throw new LinkError("ended", { code: Close.update, reason: error.kind, advice: error.kind })
        }
        const closed = error.closed
        // The host couldn't read our first message: the link's key isn't this computer's.
        if (closed?.code === Close.limit && closed.reason.startsWith("handshake")) throw new LinkError("handshake")
        throw new LinkError("ended", closed ? adviseClose(closed.code, closed.reason, true) : adviseClose(Close.lost, "timeout", true))
      }
      throw error
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
    let settleEnded: (ending: Ending) => void = () => {}
    const ended = new Promise<Ending>((resolve) => {
      settleEnded = resolve
    })
    const clock = this.#clock
    let lastHeard = clock.now()
    let silence: Timer | null = null
    let graceUsed = false
    const watch = (delay: number) => {
      const due = clock.now() + delay
      silence = clock.setTimeout(() => {
        silence = null
        const now = clock.now()
        // A page waking from a freeze: wait for frames queued while it slept, once.
        if (now - due > policy.lateGraceMs && !graceUsed) {
          graceUsed = true
          return watch(policy.lateGraceMs)
        }
        graceUsed = false
        const quiet = now - lastHeard
        if (quiet >= policy.silenceMs) secure.close(Close.lost, "heartbeat")
        else watch(policy.silenceMs - quiet)
      }, delay)
    }
    const connection: Connection = {
      secure: undefined as unknown as SecureChannel,
      handshakeHash: established.handshakeHash,
      version: established.version,
      route: ready.route,
      ended,
      signer: null,
      onMessage: () => {},
    }
    const secure = new SecureChannel({
      socket,
      transport: established.transport,
      clock,
      maxReceive,
      pacer: new Pacer(rate, clock),
      controls: ["keepalive", "pins"],
      readPins: decodePins,
      onMessage: (data) => {
        connection.admission?.answer()
        connection.onMessage(data)
      },
      onHeard: () => {
        lastHeard = clock.now()
      },
      onControl: (frame) => {
        if (frame.type === "pins") return connection.admission?.receive(frame.view)
        if (frame.type !== "keepalive") return
        // Answered from the message handler, never a timer: handlers run in hidden tabs.
        if (frame.nonce === null) return secure.sendControl(encodeAnswer(null, null))
        const nonce = frame.nonce
        const signer = connection.signer
        if (signer === null) return
        void sign(signer.privateKey, againMessage(nonce, established.handshakeHash)).then((signature) => {
          const send = () => secure.sendControl(encodeAnswer(nonce, signature))
          return this.#vault ? this.#vault.check(signer, send) : send()
        }).catch(() => secure.close(Close.lost, "proof"))
      },
      onEnd: (end: ChannelEnd) => {
        if (silence !== null) clock.clearTimeout(silence)
        const ending: Ending =
          end.by === "local" && end.code === Close.normal
            ? { code: end.code, reason: end.reason, advice: "closed" }
            : adviseClose(end.code, end.reason, true, end.by === "remote")
        if (this.#vault && end.by === "remote" && end.code === Close.unknownPhone &&
            ["revoked", "moved", "signed-out"].includes(parseReason(end.reason).word) && connection.signer &&
            (!connection.admission || connection.admission.accepted)) {
          void this.#vault.remove(connection.signer).then(() => settleEnded(parseReason(end.reason).word === "moved" ? { ...ending, advice: "moved" } : ending),
            () => settleEnded({ code: Close.lost, reason: "storage", advice: "closed" }))
        } else settleEnded(this.#vault && ending.advice === "unpaired" ? { ...ending, advice: "reconnect" } : ending)
      },
    })
    ;(connection as { secure: SecureChannel }).secure = secure
    if (established.version === 2 && this.#vault) connection.admission = new Admission(this.#vault!, secure)
    ready.connection = connection
    watch(policy.silenceMs)
    secure.sendControl(encodeMode(mode))
    // The pin is written only once a handshake with the candidate key has succeeded here, and only
    // after the channel owns the socket, so no frame can arrive while nothing reads it.
    if (this.#vault) {
      try {
        await this.#vault.confirm()
        this.#pinned = true
      } catch (error) {
        secure.close(Close.normal, "removed")
        throw error
      }
    } else if (!this.#pinned) {
      try {
        await this.#storage.setPin({ slot: this.slot, hostKey: this.hostKey, pinnedAt: Date.now() })
        this.#pinned = true
      } catch {
        // Unpinned stays unpinned; the next handshake tries again. A sign-in stops on it before
        // it makes a key or sends its code (#pinnedSession).
      }
    }
    return connection
  }

  /** This origin's active device, after settling a pending one with `hello`. Undefined when there's
   *  none, or the computer refused the pending one (then it's dropped). A pending device whose
   *  `hello` couldn't reach the computer is kept for later: that throws `ended` with its Ending.
   *  So is one whose `hello` the computer failed on (`protocol`). */
  async #pendingSettled(waits: Waits, wire = false): Promise<DeviceRecord | undefined> {
    const { active, pending } = await this.#records()
    if (!pending || (active && (!this.#vault || (wire && pending.issuer !== this.id)))) return active
    const result = await this.#hello(pending, waits)
    if (result.ok) return this.#promote(pending)
    if (result.refused === "ended") throw new LinkError("ended", result.ending)
    await this.#remove(pending, result.refused)
    return active
  }

  async settle(options: Waits = {}): Promise<Settled> {
    try {
      const { active, pending } = await this.#records()
      if (!pending) {
        // An active key isn't asked about here: `connect` and `bootstrap` do that. And with no
        // device at all there's nothing to settle, which is what `unpaired` says elsewhere.
        return active ? { outcome: "paired", device: publicDevice(active) } : { outcome: "error", kind: "unpaired" }
      }
      // A pending key is asked about even beside an active one: a pairing again whose answer was
      // lost may have replaced the active key on the computer already.
      const result = await this.#hello(pending, options)
      if (result.ok) return { outcome: "paired", device: publicDevice(await this.#promote(pending)) }
      // Not settled yet: the pending key is kept for the next try.
      if (result.refused === "ended") return { outcome: "pending", ending: result.ending }
      // The computer's own answer, inside the channel: it doesn't take this key.
      await this.#remove(pending, result.refused)
      // The pairing again never reached it, so the key from before is still the phone's.
      if (active && result.refused === "unknown") return { outcome: "paired", device: publicDevice(active) }
      return { outcome: "rejected", reason: result.refused }
    } catch (error) {
      if (!(error instanceof LinkError)) throw error
      // A connection that ended before the computer's answer: the same as never reaching it.
      if (error.kind === "ended" && error.ending) return { outcome: "pending", ending: error.ending }
      return { outcome: "error", kind: error.kind, ...(error.ending && { ending: error.ending }) }
    }
  }

  async #promote(pending: DeviceRow): Promise<DeviceRow> {
    // The durable store promotes together with the initial pin set.
    if (this.#vault) {
      const { active } = await this.#records()
      if (active?.id === pending.id && equal(active.publicKey, pending.publicKey)) return active
      throw new LinkError("pin-mismatch")
    }
    const { active } = await this.#records()
    const promoted: DeviceRecord = {
      id: pending.id,
      origin: pending.origin,
      state: "active",
      name: pending.name,
      createdAt: pending.createdAt,
      publicKey: pending.publicKey,
      privateKey: pending.privateKey,
    }
    await this.#storage.putDevice(promoted)
    if (active && active.id !== pending.id) await this.#remove(active)
    return promoted
  }

  async #forConnection(options: Waits & { readonly prepared?: Prepared }, wire = false) {
    try {
      const device = await this.#pendingSettled(options, wire)
      if (!device) throw new LinkError("unpaired")
      return device
    } catch (error) {
      options.prepared?.abort()
      throw error
    }
  }

  async connect(options: { readonly prepared?: Prepared } & Waits = {}): Promise<WireConnection> {
    const device = await this.#forConnection(options, true)
    const c = await this.#establish(options.prepared, "wire", options, this.#o.maxReceive ?? policy.maxReceive)
    const replaces = this.#lastWire?.ended ? this.#lastWire.handshakeHash : undefined
    let signature: Bytes
    try {
      signature = await sign(device.privateKey, wireMessage(c.handshakeHash, replaces))
      if (this.#vault) await this.#vault.check(device)
    } catch (error) {
      c.secure.close(Close.normal, "removed")
      throw error
    }
    const token = encodeToken({ deviceId: device.id, signature, ...(replaces && { replaces }) })
    const mine = { handshakeHash: c.handshakeHash, ended: false }
    this.#lastWire = mine
    const listeners: ((data: unknown) => void)[] = []
    const inbox: (string | ArrayBuffer)[] = []
    c.onMessage = (data) => {
      if (listeners.length === 0) inbox.push(data)
      else for (const listen of listeners) listen(data)
    }
    const closed = c.ended.then(() => {
      mine.ended = true
    })
    const secure = c.secure
    let proof: "new" | "sending" | "sent" = "new"
    const channel: WireChannel = {
      get open() {
        return secure.ended === null
      },
      send: (message) => {
        if (secure.ended) return
        const size = typeof message === "string" ? utf8(message).length : message.length
        if (size > 256 * 1024) return secure.close(Close.limit, "size")
        if (!this.#vault || proof === "sent") return secure.send(message)
        if (proof === "sending") return secure.close(Close.limit, "protocol")
        proof = "sending"
        const first = message.slice()
        void this.#vault.check(device, () => {
          c.admission?.sent(device)
          c.signer = device
          proof = "sent"
          secure.send(first)
          if (secure.queued) secure.close(Close.lost, "proof")
        }).catch(() => secure.close(Close.normal, "removed"))
      },
      listen: (receive) => {
        listeners.push(receive)
        for (const data of inbox.splice(0)) receive(data)
      },
      closed,
      close: () => secure.close(Close.normal, ""),
    }
    if (!this.#vault) c.signer = device
    const acceptWire = async (answer: { channel: WireChannel; deviceId: string; runnerId: string }) => {
      if (!c.admission) return
      if (answer?.channel !== channel || answer.deviceId !== device.id || typeof answer.runnerId !== "string") c.admission.fail()
      await c.admission.accept(device, answer.runnerId)
    }
    const result = { channel, token, deviceId: device.id, version: c.version, ended: c.ended, acceptWire }
    return result
  }

  async #openSession(prepared: Prepared | undefined, waits: Waits): Promise<BootstrapSessionImpl> {
    const c = await this.#establish(prepared, "bootstrap", waits, policy.bootstrapMaxReceive)
    return new BootstrapSessionImpl(c, this.#vault)
  }

  async #hello(record: DeviceRow, waits: Waits): Promise<
    | { ok: true }
    | { ok: false; refused: "unknown" | "refused" | "bad-proof"; words?: string }
    | { ok: false; refused: "ended"; ending: Ending }
  > {
    if (this.#vault && record.state === "pending" && record.issuer !== this.#vault.id) throw new LinkError("unresolved")
    let session: BootstrapSessionImpl
    try {
      session = await this.#openSession(undefined, waits)
    } catch (error) {
      if (error instanceof LinkError && error.kind === "ended") return { ok: false, refused: "ended", ending: error.ending ?? adviseClose(Close.lost, "", true) }
      throw error
    }
    const answer = await session.request({ op: "hello", device: record.id, signature: b64u(await sign(record.privateKey, bootstrapMessage(session.handshakeHash))) }, record)
    if (answer.header["ok"] === true) {
      try { await session.admit(record) } finally { session.close() }
      return { ok: true }
    }
    session.close()
    const refused = answer.header["refused"]
    if (session.channel2 && refused === "revoked") {
      await this.#vault!.remove(record)
      throw new LinkError("unpaired")
    }
    if (refused === "unknown") return { ok: false, refused: "unknown" }
    if (session.channel2 && (refused === "bad-proof" || refused === "refused")) throw new LinkError("host-refused")
    if (refused === "bad-proof") return { ok: false, refused: "bad-proof" }
    if (refused === "refused") return { ok: false, refused: "refused", words: typeof answer.header["words"] === "string" ? answer.header["words"] : "" }
    // Anything else (`error`: the computer failed while looking the key up) says nothing of the
    // key, which the computer may well hold: a caller that dropped it here would leave a device
    // on the computer that this phone could never open again.
    throw new LinkError("protocol")
  }

  async signIn(options: {
    readonly code: string
    readonly name: string
    readonly signal?: AbortSignal
    readonly onState?: (state: PrepareState) => void
  }): Promise<SignInResult> {
    const { code, name, signal } = options
    const codeHash = own(sha256(utf8(code)))
    const records = await this.#records()
    let active = records.active
    let pending = records.pending
    if (pending && pending.codeHash && equal(pending.codeHash, codeHash)) {
      // 1. A pending key for this same code: its answer may have been lost. Try it first.
      const hello = await this.#hello(pending, { signal, onState: options.onState })
      if (hello.ok) return { ok: true, device: publicDevice(await this.#promote(pending)) }
      if (hello.refused === "ended") throw new LinkError("ended", hello.ending)
      if (hello.refused === "refused" || hello.refused === "bad-proof") {
        await this.#remove(pending)
        return hello.refused === "refused" ? { ok: false, reason: "refused", words: hello.words ?? "" } : { ok: false, reason: "bad-proof" }
      }
      // 2. Unknown: redeem once more with the same key.
    } else {
      // A fresh code always gets a fresh key.
      if (pending && this.#vault) active = await this.#pendingSettled(options)
      else if (pending) await this.#remove(pending)
      pending = undefined
    }
    // The connection, and with it the pin, comes before the key: a key is only ever kept beside
    // the pin that leads back to its computer, so a browser with no pin holds nothing to settle.
    const session = await this.#pinnedSession(signal, options.onState)
    if (!pending) {
      try {
        const key = await makeKey()
        pending = {
          id: deviceIdOf(key.publicKey),
          origin: this.origin,
          state: "pending",
          name,
          createdAt: Date.now(),
          publicKey: key.publicKey,
          privateKey: key.privateKey,
          codeHash,
        }
        if (this.#vault) pending = await this.#vault.reserve(pending, active)
        else await this.#storage.putDevice(pending)
      } catch (error) {
        session.close()
        throw error
      }
    }
    let redeemed = await this.#redeem(session, pending, active, code, name)
    if (!this.#vault && !redeemed.ok && redeemed.reason === "bad-proof" && active) {
      // The computer wouldn't let our old device be replaced (revoked, or not this origin's): the
      // code wasn't spent. That key is no good here any more; sign in without it.
      await this.#remove(active)
      redeemed = await this.#redeem(await this.#pinnedSession(signal, options.onState), pending, undefined, code, name)
    }
    if (redeemed.ok) return { ok: true, device: publicDevice(await this.#promote(pending)) }
    if (redeemed.reason === "known-key") {
      // 3. The first sign-in finished meanwhile: back to step 1, once.
      const hello = await this.#hello(pending, { signal, onState: options.onState })
      if (hello.ok) return { ok: true, device: publicDevice(await this.#promote(pending)) }
      // `known-key` proved the computer holds this key: a lost connection keeps it for settle().
      if (hello.refused === "ended") throw new LinkError("ended", hello.ending)
      if (this.#vault) throw new LinkError("unresolved")
      await this.#remove(pending)
      if (hello.refused === "refused") return { ok: false, reason: "refused", words: hello.words ?? "" }
      return { ok: false, reason: "known-key" }
    }
    // 4. `code` (or a refusal): the next sign-in comes with a fresh code and a fresh key.
    await this.#remove(pending, "redemption")
    return redeemed
  }

  /** A bootstrap connection for a sign-in, open only with the pin on disk: the pin is written
   *  before the code is spent, or the code isn't spent. So a computer never registers a device
   *  this browser couldn't find its way back to. */
  async #pinnedSession(signal: AbortSignal | undefined, onState: ((state: PrepareState) => void) | undefined): Promise<BootstrapSessionImpl> {
    const prepared = await this.prepare({ signal, onState })
    const session = await this.#openSession(prepared, { signal })
    if (!this.#pinned) {
      session.close()
      throw new LinkError("storage")
    }
    return session
  }

  /** Spends `code` for `pending` on `session`, which it closes. */
  async #redeem(
    session: BootstrapSessionImpl,
    pending: DeviceRecord,
    active: DeviceRecord | undefined,
    code: string,
    name: string,
  ): Promise<SignInResult> {
    const h = session.handshakeHash
    const request: Record<string, unknown> = {
      op: "sign-in",
      code,
      name,
      publicKey: b64u(pending.publicKey),
      signature: b64u(await sign(pending.privateKey, signInMessage(h))),
    }
    if (active) {
      request["replaces"] = { device: active.id, signature: b64u(await sign(active.privateKey, replacesMessage(pending.publicKey, h))) }
    }
    let answer
    try {
      await this.#vault?.markSent(pending)
      answer = await session.request(request, pending, active)
      if (answer.header["ok"] === true) {
        if (answer.header["device"] !== pending.id) throw new LinkError("protocol")
        await session.admit(pending)
        return { ok: true, device: publicDevice(pending) }
      }
    } finally { session.close() }
    const refused = answer.header["refused"]
    if (refused === "code" || refused === "known-key" || refused === "bad-proof") return { ok: false, reason: refused }
    if (refused === "refused") return { ok: false, reason: "refused", words: typeof answer.header["words"] === "string" ? answer.header["words"] : "" }
    // `error` and the like: the computer failed part-way, and may have registered the key before
    // it did. The key stays pending, so the same code again asks with `hello` first.
    throw new LinkError("protocol")
  }

  async bootstrap(options: { readonly prepared?: Prepared } & Waits = {}): Promise<BootstrapSession> {
    const device = await this.#forConnection(options)
    const session = await this.#openSession(options.prepared, options)
    const answer = await session.request({ op: "hello", device: device.id, signature: b64u(await sign(device.privateKey, bootstrapMessage(session.handshakeHash))) }, device)
    if (answer.header["ok"] !== true) {
      session.close()
      if (session.channel2 && answer.header["refused"] === "revoked") {
        await this.#vault!.remove(device)
        throw new LinkError("unpaired")
      }
      if (answer.header["refused"] === "unknown" || answer.header["refused"] === "refused" ||
          (this.#vault && answer.header["refused"] === "bad-proof")) {
        if (session.channel2) throw new LinkError("host-refused")
        await this.#remove(device, answer.header["refused"])
        throw new LinkError("unpaired")
      }
      throw new LinkError("protocol")
    }
    await session.admit(device)
    session.bind(device)
    if (this.#vault) {
      try { await this.#vault.check(device) }
      catch (error) { session.close(); throw error }
    }
    return session
  }

  async signOut(options: Waits = {}): Promise<{ readonly told: boolean }> {
    if (this.#vault) {
      const told = await this.#vault.signOut(async (vault, row) => {
        const owner = new GuestImpl(this.#o, this.origin, vault, own(vault.key), true)
        // A named relay open may wait forever for a sleeping issuer.
        const limit = AbortSignal.timeout(10_000)
        const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit
        const session = await owner.#openSession(undefined, { ...options, signal })
        try {
          const signature = await sign(row.privateKey, bootstrapMessage(session.handshakeHash))
          const answer = await session.request({ op: "hello", device: row.id, signature: b64u(signature) }, row)
          if (answer.header["ok"] !== true) return session.channel2 && answer.header["refused"] === "revoked"
          await session.admit(row)
          session.bind(row)
          return (await session.request({ op: "sign-out" }, row)).header["ok"] === true
        } catch (error) {
          const ending = error instanceof LinkError ? error.ending : undefined
          return ending?.advice === "unpaired" && ["revoked", "signed-out"].includes(parseReason(ending.reason).word)
        } finally { session.close() }
      })
      return { told }
    }
    const { active, pending } = await this.#records()
    let told = false
    if (active) {
      let session: BootstrapSessionImpl | undefined
      try {
        session = (await this.bootstrap(options)) as BootstrapSessionImpl
        const answer = await session.request({ op: "sign-out" })
        told = answer.header["ok"] === true
      } catch (error) {
        // The computer's own close frame saying "signed-out"/"revoked" means it heard: only that
        // one is `unpaired` (signed, inside the channel). A socket's 4002 is anyone's to send, the
        // relay's refusal of a knock included, so it never counts (security review 12-09).
        const ending = error instanceof LinkError ? error.ending : undefined
        if (ending?.advice === "unpaired" && ["signed-out", "revoked"].includes(parseReason(ending.reason).word)) told = true
      } finally {
        session?.close()
      }
    }
    for (const record of [active, pending]) if (record) await this.#storage.deleteDevice(record.id)
    return { told }
  }

  async fetchBuild(
    options: Waits & {
      readonly prepared?: Prepared
      readonly have?: (file: ManifestFile) => boolean | Promise<boolean>
      readonly onProgress?: (done: number, total: number) => void
      readonly onManifest?: (signed: SignedEnvelope | null) => void | Promise<void>
    } = {},
  ): Promise<Build> {
    // A bootstrap connection is short (design §2): this one closes when the build is in.
    const session = await this.bootstrap(options)
    try {
      const build = await this.#fetchFiles(session, options)
      if (this.#vault) await this.#vault!.remember()
      return build
    } finally {
      session.close()
    }
  }

  async #fetchFiles(
    session: BootstrapSession,
    options: {
      readonly signal?: AbortSignal | undefined
      readonly have?: (file: ManifestFile) => boolean | Promise<boolean>
      readonly onProgress?: (done: number, total: number) => void
      readonly onManifest?: (signed: SignedEnvelope | null) => void | Promise<void>
    },
  ): Promise<Build> {
    let signed: SignedEnvelope | null = null
    let manifest: Manifest
    if (options.onManifest) {
      signed = await session.signed()
      await options.onManifest(signed)
      if (signed === null) manifest = await session.manifest()
      else {
        const bytes = decodeSigned(signed)
        manifest = { ...readManifest(bytes.manifest), build: hex(sha256(bytes.statement)) }
      }
    } else manifest = await session.manifest()
    const wanted: ManifestFile[] = []
    for (const file of manifest.files) if (!(await options.have?.(file))) wanted.push(file)
    const files = new Map<string, Uint8Array>()
    let done = 0
    options.onProgress?.(0, wanted.length)
    const queue = [...wanted]
    const worker = async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        if (options.signal?.aborted) throw new LinkError("aborted")
        const bytes = await session.file(file.path)
        if (bytes.length !== file.size || hex(sha256(bytes)) !== file.sha256.toLowerCase()) throw new LinkError("protocol")
        files.set(file.path, bytes)
        options.onProgress?.(++done, wanted.length)
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    return { manifest, files, ...(signed === null ? {} : { signed }) }
  }

  async forget(options?: { onlyIfUnpaired?: boolean }): Promise<void> {
    if (this.#vault) await this.#vault.forget(options?.onlyIfUnpaired)
    else {
      for (const record of await this.#storage.devices(this.origin)) await this.#storage.deleteDevice(record.id)
      await this.#storage.deletePin(this.slot)
    }
    this.#pinned = false
  }
}

export type PreparedImpl = Prepared & { readonly route: Route; readonly owner: GuestImpl; used?: boolean; readonly socket: RelaySocket; connection?: Connection }

class BootstrapSessionImpl implements BootstrapSession {
  readonly #c: Connection
  #nextId = 1
  readonly #waiting = new Map<number, { resolve: (e: { header: Record<string, unknown>; body: Bytes }) => void; reject: (e: Error) => void }>()
  #deviceId = ""
  #ending: Ending | null = null

  readonly #vault: Vault | undefined

  constructor(connection: Connection, vault?: Vault) {
    this.#vault = vault
    this.#c = connection
    connection.onMessage = (data) => {
      const envelope = decodeEnvelope(data)
      const id = envelope?.header["id"]
      if (!envelope || typeof id !== "number") return connection.secure.close(Close.limit, "protocol")
      const waiter = this.#waiting.get(id)
      if (!waiter) return
      this.#waiting.delete(id)
      waiter.resolve(envelope)
    }
    void connection.ended.then((ending) => {
      this.#ending = ending
      for (const waiter of this.#waiting.values()) waiter.reject(new LinkError("ended", ending))
      this.#waiting.clear()
    })
  }

  get handshakeHash(): Bytes {
    return this.#c.handshakeHash
  }
  get deviceId(): string {
    return this.#deviceId
  }
  get live(): boolean {
    return this.#ending === null && this.#deviceId !== ""
  }
  get ended(): Promise<Ending> {
    return this.#c.ended
  }

  get channel2() { return !!this.#c.admission }

  async admit(record: DeviceRow) {
    await this.#c.admission?.accept(record)
  }

  bind(record: DeviceRecord): void {
    this.#deviceId = record.id
    this.#c.signer = record
  }

  request(header: Record<string, unknown>, proof?: DeviceRow, replacing?: DeviceRow): Promise<{ header: Record<string, unknown>; body: Bytes }> {
    if (this.#ending) return Promise.reject(new LinkError("ended", this.#ending))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject })
      const send = () => {
        if (proof && header["op"] !== "sign-out") this.#c.admission?.sent(proof)
        this.#c.secure.send(encodeEnvelope({ id, ...header }))
        if (proof && this.#c.secure.queued) this.#c.secure.close(Close.lost, "proof")
      }
      if (!this.#vault || !proof) return send()
      void this.#vault.check(proof, send, replacing).catch((error) => {
        this.#waiting.delete(id)
        reject(error)
        this.close()
      })
    })
  }

  async signed(): Promise<SignedEnvelope | null> {
    const answer = await this.request({ op: "page.signed" })
    if (answer.header["refused"] === "unknown-op") return null
    if (answer.header["ok"] !== true || answer.header["size"] !== answer.body.length ||
        answer.body.length > Math.ceil(manifestMax / 3) * 4 + 128) throw new LinkError("protocol")
    try {
      const envelope = JSON.parse(fromUtf8(answer.body)) as SignedEnvelope
      decodeSigned(envelope)
      return envelope
    } catch { throw new LinkError("protocol") }
  }

  async manifest(): Promise<Manifest> {
    const answer = await this.request({ op: "page.manifest" })
    const body = answer.body
    if (answer.header["refused"] === "retired") throw new LinkError("retired")
    if (answer.header["ok"] !== true || answer.header["size"] !== body.length || body.length > manifestMax) throw new LinkError("protocol")
    return readManifest(body)
  }

  async file(path: string): Promise<Uint8Array> {
    const answer = await this.request({ op: "page.file", path })
    if (answer.header["ok"] !== true) throw new LinkError("protocol")
    return answer.body
  }

  close(): void {
    this.#c.secure.close(Close.normal, "")
  }
}

const readManifest = (body: Uint8Array): Manifest => {
  let manifest: Manifest | undefined
  try {
    manifest = JSON.parse(fromUtf8(body)) as Manifest
  } catch {
    throw new LinkError("protocol")
  }
  if (typeof manifest !== "object" || manifest === null || !Array.isArray(manifest.files)) throw new LinkError("protocol")
  // Every entry, the count and the total, before a file is fetched: a build too big is refused
  // here, not after it's held in memory (security review 12-09, finding 6).
  if (manifest.files.length > policy.buildMaxFiles) throw new LinkError("protocol")
  const paths = new Set<string>()
  let total = 0
  for (const file of manifest.files as unknown[]) {
    if (typeof file !== "object" || file === null) throw new LinkError("protocol")
    const { path, size, sha256 } = file as Record<string, unknown>
    if (typeof path !== "string" || path.length === 0 || path.length > 1024 || paths.has(path)) throw new LinkError("protocol")
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > policy.buildMaxFile) throw new LinkError("protocol")
    if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) throw new LinkError("protocol")
    paths.add(path)
    total += size
  }
  if (total > policy.buildMaxBytes) throw new LinkError("protocol")
  return manifest
}
