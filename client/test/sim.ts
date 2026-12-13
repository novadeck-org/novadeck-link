// SPDX-License-Identifier: GPL-3.0-or-later
// A virtual clock, fake WebSockets and a simulated relay that keeps contract 1's endpoint-facing
// rules: knock, `waiting`/`ready`, the splice, receipts checked against the cap, close passing.
// The phone's side of each pair has a bottleneck link (bandwidth + latency) in each direction:
// its uplink backlog shows in the guest's `bufferedAmount`; its downlink backlog sits at the
// relay, invisible to the host (as on Cloudflare).

import type { Clock, Timer, WebSocketLike } from "../src/relay.ts"
import { waitForStorage } from "./idb-clock.ts"

const MiB = 1024 * 1024

// ── Virtual clock ────────────────────────────────────────────────────────────

type Entry = { at: number; seq: number; fn: () => void; owner: ClockView | null }

const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Lets real async work (WebCrypto, promise chains) settle between virtual events. */
export const flush = async (): Promise<void> => {
  await waitForStorage()
  for (let i = 0; i < 4; i++) await realTurn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  for (let i = 0; i < 4; i++) await realTurn()
}

export class VirtualClock implements Clock {
  #now = 1_700_000_000_000
  #seq = 0
  readonly #timers = new Map<number, Entry>()

  now(): number {
    return this.#now
  }
  setTimeout(fn: () => void, ms: number): Timer {
    return this.schedule(fn, ms, null)
  }
  clearTimeout(timer: Timer): void {
    this.#timers.delete(timer as number)
  }
  schedule(fn: () => void, ms: number, owner: ClockView | null): number {
    const seq = ++this.#seq
    this.#timers.set(seq, { at: this.#now + Math.max(0, ms), seq, fn, owner })
    return seq
  }
  #next(limit: number): Entry | null {
    let best: Entry | null = null
    for (const e of this.#timers.values()) {
      if (e.at > limit) continue
      if (e.owner?.frozen) continue
      if (best === null || e.at < best.at || (e.at === best.at && e.seq < best.seq)) best = e
    }
    return best
  }
  /** Run every timer due within `ms`, letting real async work settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms
    await flush()
    for (;;) {
      const e = this.#next(end)
      if (e === null) break
      this.#timers.delete(e.seq)
      this.#now = Math.max(this.#now, e.at)
      e.fn()
      await flush()
    }
    this.#now = end
    await flush()
  }
  /** Fire the timers a thawed view missed: they run now, late, as a waking page's would. */
  thaw(view: ClockView): void {
    for (const e of this.#timers.values()) if (e.owner === view && e.at < this.#now) e.at = this.#now
  }
}

/** One endpoint's view of the clock; a frozen page's timers don't fire and its sockets deliver
 *  nothing until it thaws. */
export class ClockView implements Clock {
  frozen = false
  readonly backlog: (() => void)[] = []
  readonly clock: VirtualClock
  constructor(clock: VirtualClock) {
    this.clock = clock
  }
  now(): number {
    return this.clock.now()
  }
  setTimeout(fn: () => void, ms: number): Timer {
    return this.clock.schedule(fn, ms, this)
  }
  clearTimeout(timer: Timer): void {
    this.clock.clearTimeout(timer)
  }
  freeze(): void {
    this.frozen = true
  }
  /** Wake: missed timers fire now (late); what arrived while frozen is delivered after
   *  `deliverAfterMs`, as frames queued in the OS reach a waking page a moment later. */
  thaw(deliverAfterMs = 0): void {
    this.frozen = false
    this.clock.thaw(this)
    const backlog = this.backlog.splice(0)
    const run = () => {
      for (const fn of backlog) fn()
    }
    if (deliverAfterMs === 0) run()
    else this.clock.schedule(run, deliverAfterMs, this)
  }
}

// ── Fake WebSockets ──────────────────────────────────────────────────────────

type Listener = (event: never) => void

export class FakeSocket implements WebSocketLike {
  readyState = 0
  binaryType = "blob"
  /** Bytes sent and not yet on the wire (only the guest's uplink makes this grow). */
  pending = 0
  readonly sentLog: (string | Uint8Array)[] = []
  #listeners = new Map<string, Listener[]>()
  side: Side | null = null
  /** The page this socket belongs to, if it can freeze. */
  view: ClockView | null = null
  readonly headers: Record<string, string>
  readonly url: string

  constructor(url: string, headers: Record<string, string> = {}) {
    this.url = url
    this.headers = headers
  }
  get bufferedAmount(): number {
    return this.pending
  }
  addEventListener(type: string, listener: Listener): void {
    const list = this.#listeners.get(type) ?? []
    list.push(listener)
    this.#listeners.set(type, list)
  }
  emit(type: string, event: unknown): void {
    for (const l of this.#listeners.get(type) ?? []) (l as (e: unknown) => void)(event)
  }
  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) return
    const copy = typeof data === "string" ? data : new Uint8Array(data)
    this.sentLog.push(copy)
    this.side?.fromEndpoint(copy)
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState >= 2) return
    this.readyState = 2
    this.side?.endpointClosed(code, reason)
    this.readyState = 3
    this.emit("close", { code, reason })
  }
  /** The relay ends this socket. */
  remoteClose(code: number, reason: string): void {
    if (this.view?.frozen) {
      this.view.backlog.push(() => this.remoteClose(code, reason))
      return
    }
    if (this.readyState >= 2) return
    this.readyState = 3
    this.emit("close", { code, reason })
  }
  open(): void {
    this.readyState = 1
    this.emit("open", {})
  }
  deliver(data: string | Uint8Array): void {
    if (this.view?.frozen) {
      this.view.backlog.push(() => this.deliver(data))
      return
    }
    if (this.readyState !== 1) return
    this.emit("message", { data: typeof data === "string" ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) })
  }
}

// ── Links ────────────────────────────────────────────────────────────────────

export type LinkSpec = { readonly bytesPerSecond: number; readonly latencyMs: number }
export const fast: LinkSpec = { bytesPerSecond: 100 * MiB, latencyMs: 1 }
export const kbit = (n: number, latencyMs = 40): LinkSpec => ({ bytesPerSecond: (n * 1000) / 8, latencyMs })

/** A one-way link: messages leave in order, each after its transmission time, then latency. */
class Link {
  #busyUntil = 0
  readonly #clock: VirtualClock
  spec: LinkSpec
  blackholed = false
  constructor(clock: VirtualClock, spec: LinkSpec) {
    this.#clock = clock
    this.spec = spec
  }
  /** `onSent` when it has left the sender (its bytes no longer buffered), `onArrive` after latency. */
  carry(size: number, onSent: () => void, onArrive: () => void): void {
    const start = Math.max(this.#clock.now(), this.#busyUntil)
    const done = start + (size / this.spec.bytesPerSecond) * 1000
    this.#busyUntil = done
    this.#clock.setTimeout(() => {
      onSent()
      this.#clock.setTimeout(() => {
        if (!this.blackholed) onArrive()
      }, this.spec.latencyMs)
    }, done - this.#clock.now())
  }
}

// ── The relay ────────────────────────────────────────────────────────────────

const relayPassing = (code: number): boolean => code === 1000 || code === 1001 || (code >= 4000 && code <= 4999)

type Side = {
  fromEndpoint(data: string | Uint8Array): void
  endpointClosed(code: number, reason: string): void
}

export type RelayLimits = { rate: number; burst: number; cap: number }

export type PairStats = {
  /** Every binary message each side received, in order, as sizes (for receipt checks). */
  readonly guestAcks: number[]
  readonly hostAcks: number[]
  /** Every text and binary each endpoint wrote after `ready`, in order. */
  readonly guestWrites: (string | number)[]
  readonly hostWrites: (string | number)[]
  closed: { code: number; reason: string; by: string } | null
}

export class SimRelay {
  readonly clock: VirtualClock
  readonly limits: RelayLimits
  /** The phone's links: uplink (guest → relay) and downlink (relay → guest). */
  uplink: LinkSpec = fast
  downlink: LinkSpec = fast
  /** Called with each pair token the relay sends the host (`open <token>`). */
  onOpen: (token: string) => void = () => {}
  knock: string | null = null
  hostLive = true
  readonly pairs: Pair[] = []
  #tokens = new Map<string, GuestSocketState>()
  #seq = 0

  constructor(clock: VirtualClock, limits: Partial<RelayLimits> = {}) {
    this.clock = clock
    this.limits = { rate: 8 * MiB, burst: 4 * MiB, cap: 4 * MiB, ...limits }
  }

  /** A guest's `new WebSocket(url)`. */
  guestSocket = (url: string): FakeSocket => {
    const socket = new FakeSocket(url)
    const state = new GuestSocketState(this, socket)
    socket.side = state
    this.clock.setTimeout(() => socket.open(), 1)
    return socket
  }

  /** The host's data dial. */
  dataSocket = (url: string, headers: Record<string, string>): FakeSocket => {
    const socket = new FakeSocket(url, headers)
    const token = headers["Novadeck-Tunnel-Pair"] ?? ""
    const guest = this.#tokens.get(token)
    this.#tokens.delete(token)
    this.clock.setTimeout(() => {
      if (!guest || guest.socket.readyState !== 1) {
        // 404 reservation: a refused upgrade never opens.
        socket.remoteClose(1006, "")
        return
      }
      socket.open()
      this.pairs.push(new Pair(this, guest.socket, socket))
    }, 1)
    return socket
  }

  checkGuest(state: GuestSocketState): void {
    if (!this.hostLive || !this.knock || !state.offered.includes(this.knock)) {
      if (state.any) return state.socket.remoteClose(4000, "offline")
      state.socket.deliver("waiting")
      this.clock.setTimeout(() => state.socket.remoteClose(4000, "offline"), 600_000)
      return
    }
    const token = `t${++this.#seq}`.padEnd(43, "x")
    this.#tokens.set(token, state)
    this.onOpen(token)
  }
}

class GuestSocketState implements Side {
  offered: string[] = []
  any = false
  readonly relay: SimRelay
  readonly socket: FakeSocket
  pair: Pair | null = null
  constructor(relay: SimRelay, socket: FakeSocket) {
    this.relay = relay
    this.socket = socket
  }
  fromEndpoint(data: string | Uint8Array): void {
    if (this.pair) return this.pair.fromGuest(data)
    if (typeof data !== "string") return this.socket.remoteClose(4006, "early")
    if (!this.offered.length) {
      if (!data.startsWith("open ")) return this.socket.remoteClose(4006, "knock")
      this.any = data.startsWith("open any ")
      this.offered = data.slice(this.any ? 9 : 5).split(" ")
      this.relay.clock.setTimeout(() => this.relay.checkGuest(this), 1)
    }
  }
  endpointClosed(_code: number, _reason: string): void {
    // A closed guest frees its seat; a late dial is refused.
  }
}

/** One spliced pair, with receipts and the cap checked per contract 1 §1.7. */
export class Pair {
  readonly relay: SimRelay
  readonly guest: FakeSocket
  readonly host: FakeSocket
  readonly up: Link
  readonly down: Link
  readonly stats: PairStats = { guestAcks: [], hostAcks: [], guestWrites: [], hostWrites: [], closed: null }
  /** Per receiving socket: forwarded binary bytes and last good ack. */
  readonly toGuest = { forwarded: 0, acked: 0, second: 0, ring: new Array<number>(10).fill(0) }
  readonly toHost = { forwarded: 0, acked: 0, second: 0, ring: new Array<number>(10).fill(0) }
  /** Binary bytes written by each endpoint, delivered to the other, and the most ever between. */
  readonly flow = {
    up: { written: 0, delivered: 0, maxInTransit: 0 },
    down: { written: 0, delivered: 0, maxInTransit: 0 },
    maxGuestPending: 0,
  }
  #closed = false

  constructor(relay: SimRelay, guest: FakeSocket, host: FakeSocket) {
    this.relay = relay
    this.guest = guest
    this.host = host
    this.up = new Link(relay.clock, relay.uplink)
    this.down = new Link(relay.clock, relay.downlink)
    const self = this
    ;(guest.side as GuestSocketState).pair = this
    host.side = {
      fromEndpoint: (data) => self.fromHost(data),
      endpointClosed: (code, reason) => self.endpointClosed("host", code, reason),
    }
    const guestSide = guest.side as GuestSocketState
    guestSide.endpointClosed = (code: number, reason: string) => self.endpointClosed("guest", code, reason)
    guest.deliver("ready host=" + relay.knock)
    const { rate, burst, cap } = relay.limits
    host.deliver(`ready rate=${rate} burst=${burst} cap=${cap}`)
  }

  get closed(): boolean {
    return this.#closed
  }

  /** The guest's write: it sits in the phone's uplink (its bufferedAmount) until sent. */
  fromGuest(data: string | Uint8Array): void {
    if (this.#closed) return
    const size = typeof data === "string" ? data.length : data.length
    this.stats.guestWrites.push(typeof data === "string" ? data : data.length)
    if (typeof data !== "string") this.#wrote(this.flow.up, data.length)
    this.guest.pending += size
    this.flow.maxGuestPending = Math.max(this.flow.maxGuestPending, this.guest.pending)
    this.up.carry(size, () => (this.guest.pending -= size), () => this.#atRelayFromGuest(data))
  }

  #atRelayFromGuest(data: string | Uint8Array): void {
    if (this.#closed) return
    if (typeof data === "string") return this.#text("guest", data)
    if (!this.#forward(this.toHost, data.length)) return
    this.relay.clock.setTimeout(() => {
      this.flow.up.delivered += data.length
      this.host.deliver(data)
    }, fast.latencyMs)
  }

  fromHost(data: string | Uint8Array): void {
    if (this.#closed) return
    this.stats.hostWrites.push(typeof data === "string" ? data : data.length)
    if (typeof data !== "string") this.#wrote(this.flow.down, data.length)
    // The host's hop to the relay is fast; its backlog for a slow phone sits at the relay.
    this.relay.clock.setTimeout(() => {
      if (this.#closed) return
      if (typeof data === "string") return this.#text("host", data)
      if (!this.#forward(this.toGuest, data.length)) return
      this.down.carry(data.length, () => {}, () => {
        this.flow.down.delivered += data.length
        this.guest.deliver(data)
      })
    }, fast.latencyMs)
  }

  #wrote(flow: { written: number; delivered: number; maxInTransit: number }, size: number): void {
    flow.written += size
    flow.maxInTransit = Math.max(flow.maxInTransit, flow.written - flow.delivered)
  }

  #forward(to: { forwarded: number; acked: number; second: number; ring: number[] }, size: number): boolean {
    if (size > 65535) {
      this.close(4006, "size", "relay")
      return false
    }
    // The pair rate, as contract 1 §1.5 and relay/src/slot.ts count it: whole seconds of the
    // relay's clock, the current one and the 9 before, plus this message.
    const second = Math.floor(this.relay.clock.now() / 1000)
    const gap = Math.min(10, second - to.second)
    for (let i = 1; i <= gap; i++) to.ring[(to.second + i) % 10] = 0
    to.second = second
    const carried = to.ring.reduce((x, y) => x + y, 0)
    const { rate, burst } = this.relay.limits
    if (carried + size > rate * 10 + burst) {
      this.close(4006, "rate retry=10", "relay")
      return false
    }
    to.ring[second % 10]! += size
    if (to.forwarded + size - to.acked > this.relay.limits.cap) {
      this.close(4006, "backlog retry=5", "relay")
      return false
    }
    to.forwarded += size
    return true
  }

  #text(from: "guest" | "host", text: string): void {
    const socket = from === "guest" ? this.guest : this.host
    if (text === "ping") {
      this.relay.clock.setTimeout(() => socket.deliver("pong"), fast.latencyMs)
      return
    }
    const m = /^ack (0|[1-9]\d{0,14})$/.exec(text)
    if (!m) return this.close(4006, "text", "relay")
    const n = Number(m[1])
    const counter = from === "guest" ? this.toGuest : this.toHost
    ;(from === "guest" ? this.stats.guestAcks : this.stats.hostAcks).push(n)
    if (n > counter.forwarded || n < counter.acked + 65536) return this.close(4006, "ack", "relay")
    counter.acked = n
  }

  /** An endpoint's close travels behind the data it wrote before it, as on one ordered stream:
   *  a guest's through its uplink to the relay, a host's to the relay then down the guest's link. */
  endpointClosed(from: "guest" | "host", code: number, reason: string): void {
    if (this.#closed) return
    const passed = relayPassing(code) ? { code, reason } : { code: 4008, reason: "lost" }
    const atRelay = () => {
      if (this.#closed) return
      this.#closed = true
      this.stats.closed = { code, reason, by: from }
      if (from === "guest") this.relay.clock.setTimeout(() => this.host.remoteClose(passed.code, passed.reason), fast.latencyMs)
      else this.down.carry(0, () => {}, () => this.guest.remoteClose(passed.code, passed.reason))
    }
    if (from === "guest") this.up.carry(0, () => {}, atRelay)
    else this.relay.clock.setTimeout(atRelay, fast.latencyMs)
  }

  /** The relay closes both sides. */
  close(code: number, reason: string, by: string): void {
    if (this.#closed) return
    this.#closed = true
    this.stats.closed = { code, reason, by }
    this.guest.remoteClose(code, reason)
    this.host.remoteClose(code, reason)
  }

  /** The pair vanishes: nothing is delivered either way and no close reaches anyone (P5's 1006). */
  vanish(): void {
    this.up.blackholed = true
    this.down.blackholed = true
    this.#closed = true
  }
}
