// SPDX-License-Identifier: GPL-3.0-or-later
// The host role (Node, in Novadeck's runner): data dials, the channel's responder side, the
// per-device limit, the slot-wide heartbeat with proof, budgets, and the bootstrap server.

import { sha256 } from "@noble/hashes/sha2.js"

import { b64u, equal, fromB64u, hex, random, utf8, type Bytes } from "../bytes.ts"
import { encodeEnvelope, decodeEnvelope } from "../bootstrap.ts"
import { encodeSigned, type SignedBuild, type SignedEnvelope } from "../signed.ts"
import { SecureChannel, type ChannelEnd, type ControlFrame } from "../channel.ts"
import {
  beatMs,
  channelVersions,
  Close,
  guest as guestPolicy,
  host as policy,
  localBuffer,
  manifestMax,
  minimumCap,
  oldestSafeVersion,
} from "../constants.ts"
import { encodeKeepalive, tagLength } from "../frames.ts"
import { encodePins, isRunnerId, type PinSet } from "../pins.ts"
import { HandshakeError, respond } from "../handshake.ts"
import { serializeOrigin } from "../negotiate.ts"
import type { KeyPair } from "../noise.ts"
import {
  againMessage,
  bootstrapMessage,
  deviceIdOf,
  isDeviceId,
  parseToken,
  publicKeyLength,
  replacesMessage,
  signInMessage,
  verifyP256,
  wireMessage,
} from "../proofs.ts"
import { Pacer } from "../pace.ts"
import { parseReady, realClock, RelaySocket, type Clock, type Timer, type WebSocketLike } from "../relay.ts"

export { bootstrapOps } from "../bootstrap.ts"
export type { SignedBuild } from "../signed.ts"
export { admissionHeader, generateHostKey, generateSlotKey, knockOf, slotOf } from "./keys.ts"
export type { AdmissionOptions } from "./keys.ts"
export type { PinSet } from "../pins.ts"
export { parseToken as parseKeyToken } from "../proofs.ts"
export { adviseClose, type Advice, type Ending } from "../close.ts"
export { Close, channelVersions, oldestSafeVersion } from "../constants.ts"
export type { Clock, WebSocketLike } from "../relay.ts"

/** `@novadeck/wire`'s Channel shape. */
export type Channel = {
  readonly open: boolean
  send(message: string | Uint8Array<ArrayBuffer>): void
  listen(receive: (data: unknown) => void): void
  readonly closed: Promise<void>
  close(): void
}

/** `peer` marks a proof of `checkPeer`'s: another computer, which gets no pins and no fence holds. */
export type KeyProof = { readonly deviceId: string; readonly publicKey: Uint8Array; readonly replaces?: Uint8Array; readonly peer?: true }

export interface HostWireConnection {
  readonly channel: Channel
  readonly handshakeHash: Uint8Array
  readonly version: number
  checkToken(token: string, publicKeyFor: (deviceId: string) => Uint8Array | undefined): KeyProof | null
  bind(proof: KeyProof): boolean
  close(code?: number, reason?: string): void
}

export type Manifest = {
  readonly build: string
  readonly files: readonly { readonly path: string; readonly size: number; readonly sha256: string; readonly headers: Readonly<Record<string, string>> }[]
  readonly viewerFrame?: string
  readonly [key: string]: unknown
}

export type DeviceAnswer =
  | { readonly publicKey: Uint8Array }
  | { readonly refused: "unknown" }
  | { readonly refused: "revoked" }
  | { readonly refused: "refused"; readonly words: string }

export type SignInRequest = {
  readonly code: string
  readonly name: string
  readonly deviceId: string
  readonly publicKey: Uint8Array
  /** Already checked by the library before this call: the old device is known and unrevoked
   *  (`device()` gave its key) and signed the new key over this connection. The runner checks its
   *  own conditions (no `via`, this slot's origin) before the code, and answers `bad-proof` when
   *  one fails, so nothing is spent. `checkReplaces` stays for older callers. */
  readonly replaces?: {
    readonly deviceId: string
    readonly publicKey: Uint8Array
    readonly checkReplaces: (oldPublicKey: Uint8Array) => boolean
  }
}

export type SignInAnswer =
  | { readonly ok: true }
  | { readonly refused: "known-key" | "code" | "bad-proof" }
  | { readonly refused: "refused"; readonly words: string }

type MaybePromise<T> = T | Promise<T>

export type BootstrapHandlers = {
  device(deviceId: string): MaybePromise<DeviceAnswer>
  signIn(request: SignInRequest): MaybePromise<SignInAnswer>
  manifest(deviceId: string): MaybePromise<Manifest | { readonly refused: "retired" }>
  signed?(deviceId: string): MaybePromise<SignedBuild>
  file(deviceId: string, path: string, buildId?: string): MaybePromise<Uint8Array | undefined>
  signOut(deviceId: string): MaybePromise<void>
}

export type HostEvent =
  | { readonly type: "opened"; readonly id: number; readonly mode: "wire" | "bootstrap"; readonly version: number }
  | { readonly type: "bound"; readonly id: number; readonly deviceId: string }
  | { readonly type: "closed"; readonly id: number; readonly code: number; readonly reason: string; readonly by: "host" | "guest" | "relay" }
  | { readonly type: "relay-limits"; readonly cap: number; readonly rate: number; readonly burst: number }
  | { readonly type: "dial-failed"; readonly id: number }

export type HostOptions = {
  readonly hostKey: KeyPair
  /** Enables channel 2. Return the committed view for this device, self first. */
  readonly pool?: { readonly runnerId: string; pins(deviceId: string): PinSet }
  readonly slot: string
  readonly origin: string
  readonly dataUrl: string
  readonly maxSend: number
  readonly aggregateBudget?: number
  readonly maxConnections?: number
  /** Connections not yet authenticated, at most (default 8, at least 1): past it, a new one
   *  closes the oldest, passing over one whose sign-in the runner is handling. */
  readonly maxPending?: number
  readonly versions?: readonly number[]
  readonly oldestSafe?: number
  readonly dial?: (url: string, headers: Record<string, string>) => WebSocketLike
  readonly wire: (connection: HostWireConnection) => void
  readonly bootstrap: BootstrapHandlers
  readonly onEvent?: (event: HostEvent) => void
  /** Tests only: a virtual clock. */
  readonly clock?: Clock
}

export interface Host {
  open(pairToken: string): "dialing" | "busy"
  refreshPins(deviceId?: string): void
  fencePins(): void
  resumePins(): void
  readonly count: { readonly wire: number; readonly bootstrap: number; readonly pending: number }
  closeDevice(deviceId: string, code?: number, reason?: string): void
  closeAll(code?: number, reason?: string): void
  /** Every connection but those bound to a peer's proof. */
  closeDevices(code?: number, reason?: string): void
}

const defaultDial = (url: string, headers: Record<string, string>): WebSocketLike => {
  // Node's global WebSocket (undici) takes request headers; browsers' doesn't, but the host is Node.
  const WS = globalThis.WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocketLike
  return new WS(url, { headers })
}

export const createHost = (options: HostOptions): Host => new HostImpl(options)

/** The `ws` package's WebSocket class, as far as `wsDial` uses it (the library doesn't depend on it). */
export type WsClass = new (url: string, options: { headers: Record<string, string>; closeTimeout: number; perMessageDeflate: boolean }) => unknown

/**
 * The documented dial for Node hosts: `createHost({ dial: wsDial(WebSocket) })` with the caller's
 * `ws` class. Node's global WebSocket hears a close the relay passes on only when the TCP
 * connection ends, which under Cloudflare can be ~10 s later; `ws` with a 2 s `closeTimeout` bounds
 * that at 2 s and keeps the real close code.
 */
export const wsDial =
  (WebSocket: WsClass, closeTimeoutMs = 2000) =>
  (url: string, headers: Record<string, string>): WebSocketLike =>
    new WebSocket(url, { headers, closeTimeout: closeTimeoutMs, perMessageDeflate: false }) as WebSocketLike

class HostImpl implements Host {
  readonly o: HostOptions
  readonly clock: Clock
  readonly connections = new Set<Connection>()
  readonly wireByDevice = new Map<string, Set<Connection>>()
  readonly bootstrapByDevice = new Map<string, Set<Connection>>()
  #nextId = 1
  pinsFenced = false
  pinEpoch = 0
  #beat: Timer | null = null

  constructor(options: HostOptions) {
    if (!(options.maxSend > 0)) throw new TypeError("maxSend must be positive")
    if (options.pool && !isRunnerId(options.pool.runnerId)) throw new TypeError("invalid pool runner id")
    if (!options.pool && options.versions?.includes(2)) throw new TypeError("channel 2 requires pool")
    // The prologue binds the origin's serialization (contract 2 §2.2): a setting saved with a
    // trailing slash, upper case or `:443` would otherwise fail every handshake.
    const origin = serializeOrigin(options.origin)
    if (origin === null) throw new TypeError(`origin isn't an http(s) origin: ${options.origin}`)
    // Contract 2 §2.5: the guest takes at most 40 MiB in one message, so no budget goes past it.
    this.o = { ...options, origin, maxSend: Math.min(options.maxSend, guestPolicy.maxReceive) }
    this.clock = options.clock ?? realClock
  }

  get count() {
    let wire = 0
    let bootstrap = 0
    let pending = 0
    for (const c of this.connections) {
      if (c.mode === "wire") wire++
      else if (c.mode === "bootstrap") bootstrap++
      else pending++
    }
    return { wire, bootstrap, pending }
  }

  event(event: HostEvent): void {
    try {
      this.o.onEvent?.(event)
    } catch {
      // A listener's failure is never the channel's.
    }
  }

  open(pairToken: string): "dialing" | "busy" {
    // Anyone with the host key can reach this far, so connections that haven't authenticated get a
    // few places, and a new one takes the oldest's: a real phone authenticates within a round trip
    // or two, and a flood can't keep it out by holding every place (review 12-09).
    // One whose sign-in or hello the runner is handling is passed over while another can go: its
    // proof has checked out, and closing it would lose an answer the runner has given.
    const pending = [...this.connections].filter((c) => c.stage !== "bound")
    if (pending.length >= Math.max(1, this.o.maxPending ?? policy.maxPending)) {
      ;(pending.find((c) => !c.authenticating) ?? pending[0])!.close(Close.lost, "evicted")
    }
    if (this.connections.size >= (this.o.maxConnections ?? policy.maxConnections)) return "busy"
    const ws = (this.o.dial ?? defaultDial)(this.o.dataUrl, { "Novadeck-Tunnel-Pair": pairToken })
    const connection = new Connection(this, this.#nextId++, new RelaySocket(ws))
    this.connections.add(connection)
    this.#startBeat()
    return "dialing"
  }

  refreshPins(deviceId?: string): void {
    for (const c of [...this.connections]) {
      if (deviceId === undefined || c.deviceId === deviceId) c.refreshPins()
    }
  }

  fencePins(): void {
    this.pinsFenced = true
    this.pinEpoch++
    for (const c of this.connections) c.cancelRefresh()
  }

  resumePins(): void {
    this.pinsFenced = false
    this.refreshPins()
  }

  closeDevice(deviceId: string, code: number = Close.unknownPhone, reason = "revoked"): void {
    for (const c of [...this.connections])
      if (c.deviceId === deviceId && !c.signingOut) c.close(code, reason)
  }

  closeAll(code: number = Close.away, reason = "off"): void {
    for (const c of [...this.connections]) c.close(code, reason)
  }

  closeDevices(code: number = Close.away, reason = "off"): void {
    // One that hasn't said who it is may be a peer: it is told to come back, not to stay away.
    for (const c of [...this.connections]) if (!c.peer) c.close(c.deviceId === null ? Close.lost : code, reason)
  }

  forget(connection: Connection): void {
    this.connections.delete(connection)
    if (connection.deviceId !== null) {
      for (const byDevice of [this.wireByDevice, this.bootstrapByDevice]) {
        const set = byDevice.get(connection.deviceId)
        set?.delete(connection)
        if (set?.size === 0) byDevice.delete(connection.deviceId)
      }
    }
    if (this.connections.size === 0 && this.#beat !== null) {
      this.clock.clearTimeout(this.#beat)
      this.#beat = null
    }
  }

  /** One timer for the slot, so all its pairs beat together. */
  #startBeat(): void {
    if (this.#beat !== null) return
    const tick = () => {
      this.#beat = this.clock.setTimeout(tick, beatMs)
      for (const c of [...this.connections]) c.tick()
    }
    this.#beat = this.clock.setTimeout(tick, beatMs)
  }

  /** Queued plus in flight, across every connection. */
  get charged(): number {
    let total = 0
    for (const c of this.connections) total += c.charged
    return total
  }

  /** Past the aggregate budget: close the connection with the most queued bytes. */
  relieve(extra: number): void {
    const budget = this.o.aggregateBudget ?? policy.aggregateBudget
    while (this.charged + extra > budget) {
      let worst: Connection | null = null
      for (const c of this.connections) if (worst === null || c.queued > worst.queued) worst = c
      if (worst === null || worst.queued === 0) return
      worst.close(Close.limit, "budget retry=30")
    }
  }
}

type Stage = "dialing" | "handshake" | "mode" | "proof" | "bound" | "ended"

class Connection {
  readonly host: HostImpl
  readonly id: number
  readonly socket: RelaySocket
  stage: Stage = "dialing"
  mode: "wire" | "bootstrap" | null = null
  deviceId: string | null = null
  /** Bound to another computer's proof, not a phone's. */
  peer = false
  // A sign-out committing on this connection: the device's revocation leaves it to answer, and it
  // closes itself once its answer is written.
  signingOut = false
  #signedBuild: Promise<{ envelope: SignedEnvelope; id: string }> | undefined
  publicKey: Uint8Array | null = null
  handshakeHash: Bytes = new Uint8Array(0)
  version = 0
  channel: SecureChannel | null = null
  #deadline: Timer | null = null
  #silence: Timer | null = null
  #lastHeard = 0
  #ticks = 0
  #outstanding: { nonce: Bytes; timer: Timer } | null = null
  #listeners: ((data: unknown) => void)[] = []
  #inbox: (string | ArrayBuffer)[] = []
  #settleClosed: () => void = () => {}
  readonly closed: Promise<void>
  #signingIn = false
  #spent = false
  #lastPins: Bytes | null = null
  #refresh: Timer | null = null
  #pacer: Pacer | null = null

  /** A `hello` or `sign-in` the runner is handling. */
  get authenticating(): boolean {
    return this.#signingIn
  }

  constructor(host: HostImpl, id: number, socket: RelaySocket) {
    this.host = host
    this.id = id
    this.socket = socket
    this.closed = new Promise((resolve) => {
      this.#settleClosed = resolve
    })
    this.#deadline = this.clock.setTimeout(() => this.close(Close.lost, "timeout"), policy.readyDeadlineMs)
    socket.onText((text) => this.#text(text))
    socket.onClose((closed) => {
      if (!closed.opened) host.event({ type: "dial-failed", id })
      if (this.channel === null) this.#ended({ code: closed.code, reason: closed.reason, by: "socket" })
    })
  }

  get clock(): Clock {
    return this.host.clock
  }
  get queued(): number {
    return this.channel?.queued ?? 0
  }
  get charged(): number {
    return this.channel ? this.channel.queued + this.channel.inFlight : 0
  }

  #text(text: string): void {
    if (this.stage !== "dialing") return
    const params = parseReady(text)
    if (params === null) return // `waiting` and unknown text before `ready` are ignored
    const cap = params.get("cap")
    const rate = params.get("rate")
    const burst = params.get("burst")
    if (cap === undefined || cap < minimumCap || rate === undefined || burst === undefined || rate <= 0 || burst <= 0) {
      // Contract 1 §1.7: "this relay's limits are too tight"; 4005 crosses to the guest.
      this.host.event({ type: "relay-limits", cap: cap ?? 0, rate: rate ?? 0, burst: burst ?? 0 })
      this.close(Close.update, "relay-limits")
      return
    }
    this.socket.markReady()
    this.stage = "handshake"
    this.#clearDeadline()
    const deadlineAt = this.clock.now() + policy.modeDeadlineMs
    this.#deadline = this.clock.setTimeout(() => this.close(Close.lost, "timeout"), policy.modeDeadlineMs)
    const pacer = new Pacer({ rate, burst }, this.clock)
    this.#pacer = pacer
    const o = this.host.o
    respond(this.socket, {
      hostKey: o.hostKey,
      slot: o.slot,
      origin: o.origin,
      versions: o.versions ?? (o.pool ? [1, 2] : channelVersions),
      oldestSafe: o.oldestSafe ?? oldestSafeVersion,
      clock: this.clock,
      deadlineAt,
    }).then(
      (established) => {
        if (this.stage === "ended") return
        this.handshakeHash = established.handshakeHash
        this.version = established.version
        this.stage = "mode"
        this.#lastHeard = this.clock.now()
        this.channel = new SecureChannel({
          socket: this.socket,
          transport: established.transport,
          clock: this.clock,
          maxReceive: policy.maxReceive,
          pacer,
          controls: ["mode", "answer"],
          modeFirst: true,
          onMessage: (data) => this.#message(data),
          onControl: (frame) => this.#control(frame),
          onHeard: () => {
            this.#lastHeard = this.clock.now()
          },
          onEnd: (end) => this.#ended(end),
        })
      },
      (error: unknown) => {
        if (!(error instanceof HandshakeError)) this.close(Close.limit, "protocol")
      },
    )
  }

  #control(frame: ControlFrame): void {
    if (frame.type === "mode") {
      if (this.stage !== "mode") return this.close(Close.limit, "protocol")
      this.mode = frame.mode
      this.stage = "proof"
      this.#clearDeadline()
      this.#deadline = this.clock.setTimeout(() => this.close(Close.lost, "timeout"), policy.proofDeadlineMs)
      this.host.event({ type: "opened", id: this.id, mode: frame.mode, version: this.version })
      if (frame.mode === "wire") {
        try {
          this.host.o.wire(this.#wireConnection())
        } catch {
          this.close(Close.limit, "error")
        }
      }
      return
    }
    if (this.stage === "mode") return this.close(Close.limit, "protocol") // the first frame names the mode
    if (frame.type === "answer") this.#answer(frame.nonce, frame.signature)
    // A keepalive from the guest has no meaning; it counts as heard, nothing more.
  }

  #message(data: string | ArrayBuffer): void {
    if (this.mode === "wire") {
      if (this.#listeners.length === 0) this.#inbox.push(data)
      else for (const listen of this.#listeners) listen(data)
      return
    }
    if (this.mode === "bootstrap") void this.#bootstrap(data)
    else this.close(Close.limit, "protocol")
  }

  #wireConnection(): HostWireConnection {
    const connection = this
    const channel: Channel = {
      get open() {
        return connection.stage !== "ended"
      },
      send: (message) => connection.send(message),
      listen: (receive) => {
        connection.#listeners.push(receive)
        const inbox = connection.#inbox.splice(0)
        for (const data of inbox) receive(data)
      },
      closed: this.closed,
      close: () => connection.close(Close.normal, ""),
    }
    return {
      channel,
      handshakeHash: this.handshakeHash,
      version: this.version,
      checkToken: (token, publicKeyFor) => this.#checkToken(token, publicKeyFor),
      bind: (proof) => this.#bind(proof),
      close: (code, reason) => this.close(code, reason),
    }
  }

  send(message: string | Uint8Array): void {
    if (this.channel === null || this.stage === "ended") return
    const length = typeof message === "string" ? new TextEncoder().encode(message).length : message.length
    if (this.charged + length > this.host.o.maxSend) {
      this.close(Close.limit, "budget retry=5")
      return
    }
    this.host.relieve(length)
    if (this.#isEnded()) return
    this.channel.send(message)
  }

  #checkToken(token: string, publicKeyFor: (deviceId: string) => Uint8Array | undefined): KeyProof | null {
    const parts = parseToken(token)
    if (parts === null) return null
    let publicKey: Uint8Array | undefined
    try {
      publicKey = publicKeyFor(parts.deviceId)
    } catch {
      return null
    }
    if (publicKey === undefined || publicKey.length !== publicKeyLength) return null
    if (deviceIdOf(publicKey) !== parts.deviceId) return null
    if (!verifyP256(publicKey, parts.signature, wireMessage(this.handshakeHash, parts.replaces))) return null
    return parts.replaces ? { deviceId: parts.deviceId, publicKey, replaces: parts.replaces } : { deviceId: parts.deviceId, publicKey }
  }

  cancelRefresh(): void {
    if (this.#refresh !== null) this.clock.clearTimeout(this.#refresh)
    this.#refresh = null
  }

  #retryRefresh(ms: number): void {
    // Queue only the need for a refresh. Read the committed snapshot at write time.
    this.#refresh = this.clock.setTimeout(() => {
      this.#refresh = null
      this.refreshPins()
    }, ms)
  }

  refreshPins(initial = false): void {
    if (this.version !== 2 || this.stage !== "bound" || this.deviceId === null || !this.channel || this.peer) return
    if (this.host.pinsFenced || this.#refresh !== null) return
    // Bind is synchronous. The initial control goes straight to the socket
    // before success. Only later refreshes wait for buffer or pacing capacity.
    if (!initial && this.socket.bufferedAmount >= localBuffer) return this.#retryRefresh(20)
    const epoch = this.host.pinEpoch
    try {
      const pool = this.host.o.pool!
      const view = pool.pins(this.deviceId)
      const bytes = encodePins(view)
      if (view.add[0]!.runnerId !== pool.runnerId || !equal(view.add[0]!.hostKey, this.host.o.hostKey.publicKey)) {
        return this.close(Close.limit, "error")
      }
      if (this.#lastPins && equal(bytes, this.#lastPins)) return
      if (this.#isEnded() || this.host.pinsFenced || epoch !== this.host.pinEpoch) return
      const wait = this.#pacer!.waitFor(bytes.length + tagLength)
      if (!initial && wait > 0) return this.#retryRefresh(wait)
      this.channel.sendControl(bytes)
      this.#lastPins = bytes
    } catch {
      this.close(Close.limit, "error")
    }
  }

  #bind(proof: KeyProof): boolean {
    if (this.stage === "ended") return false
    if (this.stage === "bound") return this.deviceId === proof.deviceId && this.publicKey !== null && equal(this.publicKey, proof.publicKey)
    // A fence holds phones back while their hosts change, which peers may be what changes them.
    if (this.version === 2 && this.host.pinsFenced && !proof.peer) {
      this.close(Close.away, "off")
      return false
    }
    if (this.mode === "wire") {
      const set = this.host.wireByDevice.get(proof.deviceId) ?? new Set<Connection>()
      if (proof.replaces) {
        // Only this device's own connections; a name the host doesn't know closes nothing.
        for (const other of set) {
          if (equal(other.handshakeHash, proof.replaces)) other.close(Close.lost, "replaced")
        }
      }
      if (set.size >= policy.wirePerDevice) {
        this.close(Close.busy, "device-limit")
        return false
      }
      set.add(this)
      this.host.wireByDevice.set(proof.deviceId, set)
    } else {
      // Bootstrap connections are short (contract 2 §2.10), but a device could hold many and keep
      // every pair (security review 12-09, finding 7): past the cap its oldest goes.
      const set = this.host.bootstrapByDevice.get(proof.deviceId) ?? new Set<Connection>()
      for (const old of [...set].slice(0, Math.max(0, set.size - policy.bootstrapPerDevice + 1))) old.close(Close.lost, "replaced")
      set.add(this)
      this.host.bootstrapByDevice.set(proof.deviceId, set)
    }
    this.deviceId = proof.deviceId
    this.publicKey = proof.publicKey
    this.peer = proof.peer === true
    this.stage = "bound"
    this.#clearDeadline()
    if (this.version === 2 && !this.peer) {
      this.refreshPins(true)
      if (!this.#lastPins || this.#isEnded()) {
        this.close(Close.away, "off")
        return false
      }
    }
    // The nonce count starts at authentication; silence is watched from here.
    this.#ticks = 0
    this.#watchSilence()
    this.host.event({ type: "bound", id: this.id, deviceId: proof.deviceId })
    return true
  }

  tick(): void {
    if (this.stage !== "bound" || this.channel === null) return
    this.#ticks++
    if (this.#ticks % policy.nonceEveryTicks === 0 && this.#outstanding === null) {
      const nonce = random(32)
      this.#ticks = 0
      this.#outstanding = {
        nonce,
        timer: this.clock.setTimeout(() => this.close(Close.lost, "heartbeat"), policy.answerDeadlineMs),
      }
      this.channel.sendControl(encodeKeepalive(nonce))
    } else {
      this.channel.sendControl(encodeKeepalive(null))
    }
  }

  #answer(nonce: Bytes | null, signature: Bytes | null): void {
    if (nonce === null || signature === null || this.#outstanding === null || this.publicKey === null) return
    if (!equal(nonce, this.#outstanding.nonce)) return // a stale or unknown nonce: ignored
    if (!verifyP256(this.publicKey, signature, againMessage(nonce, this.handshakeHash))) {
      this.close(Close.lost, "proof")
      return
    }
    this.clock.clearTimeout(this.#outstanding.timer)
    this.#outstanding = null
  }

  #watchSilence(): void {
    const check = () => {
      this.#silence = null
      if (this.stage === "ended") return
      const quiet = this.clock.now() - this.#lastHeard
      if (quiet >= policy.silenceMs) this.close(Close.lost, "heartbeat")
      else this.#silence = this.clock.setTimeout(check, policy.silenceMs - quiet)
    }
    if (this.#silence === null) this.#silence = this.clock.setTimeout(check, Math.max(0, policy.silenceMs - (this.clock.now() - this.#lastHeard)))
  }

  #isEnded(): boolean {
    return this.stage === "ended"
  }

  #clearDeadline(): void {
    if (this.#deadline !== null) this.clock.clearTimeout(this.#deadline)
    this.#deadline = null
  }

  /** Resolves when nothing waits in this connection's own queue, or after `maxMs`. */
  #drained(maxMs: number): Promise<void> {
    const until = this.clock.now() + maxMs
    return new Promise((resolve) => {
      const check = () => {
        if (this.#isEnded() || this.channel === null || this.channel.queued === 0 || this.clock.now() >= until) return resolve()
        this.clock.setTimeout(check, 20)
      }
      check()
    })
  }

  close(code: number = Close.normal, reason = ""): void {
    if (this.stage === "ended") return
    if (this.channel) this.channel.close(code, reason)
    else this.socket.close(code, reason)
    // The channel's onEnd (or the socket's close) calls #ended.
    if (!this.#isEnded()) this.#ended({ code, reason, by: "local" })
  }

  #ended(end: ChannelEnd): void {
    if (this.stage === "ended") return
    this.stage = "ended"
    this.cancelRefresh()
    this.#clearDeadline()
    if (this.#silence !== null) this.clock.clearTimeout(this.#silence)
    if (this.#outstanding !== null) this.clock.clearTimeout(this.#outstanding.timer)
    this.#outstanding = null
    this.host.forget(this)
    this.host.event({
      type: "closed",
      id: this.id,
      code: end.code,
      reason: end.reason,
      by: end.by === "local" ? "host" : end.by === "remote" ? "guest" : "relay",
    })
    this.#settleClosed()
  }

  // ── Bootstrap ─────────────────────────────────────────────────────────────

  async #bootstrap(data: string | ArrayBuffer): Promise<void> {
    // Refused once before binding: the connection is closing, and nothing more on it is read.
    if (this.#spent) return
    const envelope = decodeEnvelope(data)
    const id = envelope?.header["id"]
    if (envelope === null || typeof id !== "number" || !Number.isSafeInteger(id)) return this.close(Close.limit, "protocol")
    const h = envelope.header
    const reply = (header: Record<string, unknown>, body?: Uint8Array) => {
      if (this.stage !== "ended") this.send(encodeEnvelope({ id, ...header }, body))
    }
    // One attempt per connection before it's bound (review 12-09): anyone with the host key gets
    // this far, so a refused `hello` or `sign-in`, or any other call, is answered and then the
    // connection closes, once the answer is written. A bound connection's refusals leave it open.
    const refuse = (header: Record<string, unknown>) => {
      if (this.stage === "bound") return reply(header)
      this.#spent = true
      reply(header)
      void this.#drained(2_000).then(() => this.close(Close.normal, "refused"))
    }
    const handlers = this.host.o.bootstrap
    try {
      switch (h["op"]) {
        case "hello": {
          if (this.stage !== "proof" || this.#signingIn) return refuse({ refused: "bound" })
          const deviceId = h["device"]
          const signature = typeof h["signature"] === "string" ? fromB64u(h["signature"]) : null
          if (typeof deviceId !== "string" || !isDeviceId(deviceId) || signature === null) return refuse({ refused: "bad-proof" })
          // One authentication at a time: a hello and a sign-in racing would leave one unanswered.
          this.#signingIn = true
          let answer: DeviceAnswer
          try {
            answer = await handlers.device(deviceId)
          } finally {
            this.#signingIn = false
          }
          if ("refused" in answer) {
            if (answer.refused === "revoked" && this.version !== 2) return refuse({ refused: "refused", words: "this phone was signed out" })
            return refuse(answer.refused === "refused" ? { refused: "refused", words: answer.words } : { refused: answer.refused })
          }
          if (deviceIdOf(answer.publicKey) !== deviceId || !verifyP256(answer.publicKey, signature, bootstrapMessage(this.handshakeHash))) {
            return refuse({ refused: "bad-proof" })
          }
          if (!this.#bind({ deviceId, publicKey: answer.publicKey })) return this.#isEnded() ? undefined : reply({ refused: "bound" })
          return reply({ ok: true })
        }
        case "sign-in": {
          if (this.stage !== "proof" || this.#signingIn) return refuse({ refused: "bound" })
          const publicKey = typeof h["publicKey"] === "string" ? fromB64u(h["publicKey"]) : null
          const signature = typeof h["signature"] === "string" ? fromB64u(h["signature"]) : null
          const code = h["code"]
          const name = h["name"]
          if (typeof code !== "string" || typeof name !== "string" || code.length > 512 || name.length > 256) return refuse({ refused: "bad-proof" })
          if (publicKey === null || signature === null || !verifyP256(publicKey, signature, signInMessage(this.handshakeHash))) {
            return refuse({ refused: "bad-proof" })
          }
          const deviceId = deviceIdOf(publicKey)
          let replaces: SignInRequest["replaces"]
          const r = h["replaces"]
          if (r !== undefined) {
            const rec = r as Record<string, unknown>
            const old = rec["device"]
            const rsig = typeof rec["signature"] === "string" ? fromB64u(rec["signature"]) : null
            if (typeof old !== "string" || !isDeviceId(old) || rsig === null) return refuse({ refused: "bad-proof" })
          }
          this.#signingIn = true
          let answer: SignInAnswer
          try {
            if (r !== undefined) {
              // `replaces` is checked before the runner sees the code, so a bad one spends nothing
              // (contract 2 §2.10): a device the computer knows, unrevoked, that signed this key.
              const rec = r as Record<string, unknown>
              const old = rec["device"] as string
              const rsig = fromB64u(rec["signature"] as string)!
              const known = await handlers.device(old)
              const hh = this.handshakeHash
              if ("refused" in known || deviceIdOf(known.publicKey) !== old || !verifyP256(known.publicKey, rsig, replacesMessage(publicKey, hh))) {
                return refuse({ refused: "bad-proof" })
              }
              const oldKey = known.publicKey
              replaces = { deviceId: old, publicKey: oldKey, checkReplaces: (k) => equal(k, oldKey) }
            }
            if (this.version === 2 && this.host.pinsFenced) return this.close(Close.away, "off")
            answer = await handlers.signIn({ code, name, deviceId, publicKey, ...(replaces && { replaces }) })
          } finally {
            this.#signingIn = false
          }
          if ("refused" in answer) return refuse(answer.refused === "refused" ? { refused: "refused", words: answer.words } : { refused: answer.refused })
          if (!this.#bind({ deviceId, publicKey })) return this.#isEnded() ? undefined : reply({ refused: "bound" })
          return reply({ ok: true, device: deviceId })
        }
        case "page.signed": {
          if (this.stage !== "bound" || this.deviceId === null) return refuse({ refused: "unbound" })
          if (!handlers.signed) return refuse({ refused: "unknown-op" })
          this.#signedBuild ??= Promise.resolve(handlers.signed(this.deviceId)).then(build => {
            // Own the snapshot before encoding or hashing, including asynchronous handlers.
            const envelope = encodeSigned(build)
            const statement = new Uint8Array(build.statement)
            return { envelope, id: hex(sha256(statement)) }
          })
          const { envelope } = await this.#signedBuild
          const body = utf8(JSON.stringify(envelope))
          return reply({ ok: true, size: body.length }, body)
        }
        case "page.manifest": {
          if (this.stage !== "bound" || this.deviceId === null) return refuse({ refused: "unbound" })
          // The manifest goes in the body, like a file: a real build's is far over the 64 KiB header.
          const manifest = await handlers.manifest(this.deviceId)
          if ("refused" in manifest && manifest.refused === "retired") return refuse({ refused: "retired" })
          const body = utf8(JSON.stringify(manifest))
          if (body.length > manifestMax) return refuse({ refused: "error" })
          return reply({ ok: true, size: body.length }, body)
        }
        case "page.file": {
          if (this.stage !== "bound" || this.deviceId === null) return refuse({ refused: "unbound" })
          const path = h["path"]
          if (typeof path !== "string" || path.length > 1024) return refuse({ refused: "not-found" })
          const build = await this.#signedBuild
          const bytes = await handlers.file(this.deviceId, path, build?.id)
          if (bytes === undefined) return refuse({ refused: "not-found" })
          return reply({ ok: true, size: bytes.length }, bytes)
        }
        case "sign-out": {
          if (this.stage !== "bound" || this.deviceId === null) return refuse({ refused: "unbound" })
          // One at a time: a second can't clear the first's hold on this connection.
          if (this.signingOut) return refuse({ refused: "error" })
          const deviceId = this.deviceId
          // Signed out first: `ok` is the computer's word, in the channel, that the device is out,
          // and a failure answers `error` (the guest reads it as not told). The revocation the
          // runner makes closes the device's other connections, not this one, which answers.
          this.signingOut = true
          try {
            await handlers.signOut(deviceId)
          } catch {
            // The device may be out all the same (the runner failed after its revoke, and
            // closeDevice spared this connection): this one's job ends here either way.
            refuse({ refused: "error" })
            await this.#drained(2_000)
            this.close(Close.normal, "error")
            return
          }
          reply({ ok: true })
          // The answer may sit behind a large page.file: wait until it's written (or 10 s).
          await this.#drained(10_000)
          this.close(Close.unknownPhone, "signed-out")
          return
        }
        default:
          return refuse({ refused: "unknown-op" })
      }
    } catch {
      refuse({ refused: "error" })
    }
  }
}

export { b64u }
