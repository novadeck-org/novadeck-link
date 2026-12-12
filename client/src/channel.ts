// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 after the handshake: framing, the credit window, no-progress, reassembly, pacing.
// Both roles use it; their heartbeats sit on top (host.ts, guest.ts).

import { fromUtf8, type Bytes } from "./bytes.ts"
import { cutReason } from "./close.ts"
import { Close, creditStep, localBuffer, noProgressMs, reassemblyMs, windowBytes } from "./constants.ts"
import {
  dataHeader,
  decodeFrame,
  encodeClose,
  encodeCredit,
  encodeData,
  tagLength,
  type Frame,
} from "./frames.ts"
import { maxNoiseMessage, type Transport } from "./noise.ts"
import type { Pacer } from "./pace.ts"
import type { decodePins } from "./pins.ts"
import type { Clock, RelaySocket, Timer } from "./relay.ts"

export type EndedBy = "local" | "remote" | "socket"
export type ChannelEnd = { readonly code: number; readonly reason: string; readonly by: EndedBy }

export type ControlFrame = Extract<Frame, { type: "mode" | "keepalive" | "answer" | "pins" }>

export type SecureChannelOptions = {
  readonly socket: RelaySocket
  readonly transport: Transport
  readonly clock: Clock
  /** The largest data message accepted from the other end. */
  readonly maxReceive: number
  /** Paces every binary byte this end writes against the relay's pair rate. */
  readonly pacer?: Pacer | undefined
  readonly onMessage: (data: string | ArrayBuffer) => void
  readonly onControl: (frame: ControlFrame) => void
  /** Only a channel 2 guest installs a pin decoder. */
  readonly readPins?: typeof decodePins
  /** The control frames the other end may send this one (contract 2 §2.3): the host gets `mode`
   *  and `answer`, the guest `keepalive` and (on 2) `pins`. Anything else closes `4006 protocol`. */
  readonly controls?: readonly ControlFrame["type"][]
  /** The host's: the first frame must be the mode (§2.4). */
  readonly modeFirst?: boolean
  /** Any authenticated frame from the other end. */
  readonly onHeard: () => void
  readonly onEnd: (end: ChannelEnd) => void
}

type Outgoing = { readonly bytes: Bytes; readonly binary: boolean; offset: number; started: boolean }

const pumpRetryMs = 20
/** Under the pace, the smallest chunk worth a fragment of its own. */
const paceSliver = 16 * 1024

/**
 * One end of an established channel. Data waits in this end's own queue and is sealed only when
 * it's written, since Noise messages must go out in order; control frames are sealed and written
 * at once, whatever the socket's `bufferedAmount`.
 */
export class SecureChannel {
  readonly #o: SecureChannelOptions
  readonly #queue: Outgoing[] = []
  #queued = 0
  #sent = 0
  #credited = 0
  #received = 0
  #creditedStep = 0
  #assembly: Assembly | null = null
  #assemblyTimer: Timer | null = null
  #noProgressTimer: Timer | null = null
  #pumpTimer: Timer | null = null
  #ended: ChannelEnd | null = null
  #remoteClose: { code: number; reason: string } | null = null
  #localClose: { code: number; reason: string } | null = null

  #modeFirst: boolean

  constructor(options: SecureChannelOptions) {
    this.#o = options
    this.#modeFirst = options.modeFirst === true
    options.socket.onBinary((bytes) => this.#receive(bytes))
    options.socket.onClose((closed) => {
      const local = this.#localClose
      const remote = this.#remoteClose
      this.#end(
        local ? { ...local, by: "local" } : remote ? { ...remote, by: "remote" } : { code: closed.code, reason: closed.reason, by: "socket" },
      )
    })
  }

  get ended(): ChannelEnd | null {
    return this.#ended
  }
  /** Data bytes queued here, not yet written. */
  get queued(): number {
    return this.#queued
  }
  /** Data bytes written and not yet credited. */
  get inFlight(): number {
    return this.#sent - this.#credited
  }
  /** Whether the no-progress deadline is running (for tests). */
  get blockedOnCredit(): boolean {
    return this.#noProgressTimer !== null
  }

  send(data: string | Uint8Array): void {
    if (this.#ended) return
    const binary = typeof data !== "string"
    const bytes = binary ? new Uint8Array(data) : new TextEncoder().encode(data)
    this.#queue.push({ bytes: bytes as Bytes, binary, offset: 0, started: false })
    this.#queued += bytes.length
    this.pump()
  }

  /** Seal and write a control frame now (ahead of queued data, outside credit). */
  sendControl(plain: Bytes): void {
    if (this.#ended) return
    this.#write(plain)
  }

  close(code: number = Close.normal, reason = ""): void {
    if (this.#ended) return
    const cut = cutReason(reason)
    this.#localClose = { code, reason: cut }
    this.#write(encodeClose(code, cut))
    this.#o.socket.close(code, cut)
    this.#end({ code, reason: cut, by: "local" })
  }

  /** Write as much queued data as the local buffer, the window and the pace allow. */
  pump(): void {
    if (this.#ended) return
    if (this.#pumpTimer !== null) {
      this.#o.clock.clearTimeout(this.#pumpTimer)
      this.#pumpTimer = null
    }
    while (this.#queue.length > 0) {
      if (this.#o.socket.bufferedAmount >= localBuffer) return this.#retryPump(pumpRetryMs)
      const head = this.#queue[0]!
      const first = !head.started
      const overhead = tagLength + dataHeader(first)
      const remaining = head.bytes.length - head.offset
      const usable = windowBytes - (this.#sent - this.#credited) - overhead
      if (usable < Math.min(1, remaining) || usable < 0) {
        // Queued data can't advance for lack of usable credit.
        this.#armNoProgress()
        return
      }
      let chunk = Math.min(remaining, maxNoiseMessage - overhead, usable)
      const pacer = this.#o.pacer
      if (pacer) {
        // Wait for room for a useful fragment rather than writing slivers.
        const want = overhead + Math.min(chunk, paceSliver)
        const room = pacer.room()
        if (room < want) return this.#retryPump(pacer.waitFor(want))
        chunk = Math.min(chunk, room - overhead)
      }
      const more = head.offset + chunk < head.bytes.length
      const plain = encodeData(first, more, head.binary, head.bytes.length, head.bytes.subarray(head.offset, head.offset + chunk))
      const written = this.#write(plain)
      this.#sent += written
      head.offset += chunk
      head.started = true
      this.#queued -= chunk
      if (!more) this.#queue.shift()
    }
    this.#disarmNoProgress()
  }

  #retryPump(ms: number): void {
    if (this.#pumpTimer === null) this.#pumpTimer = this.#o.clock.setTimeout(() => {
      this.#pumpTimer = null
      this.pump()
    }, ms)
  }

  #write(plain: Bytes): number {
    const sealed = this.#o.transport.send.seal(plain)
    this.#o.pacer?.spend(sealed.length)
    this.#o.socket.sendBinary(sealed)
    return sealed.length
  }

  #armNoProgress(): void {
    if (this.#noProgressTimer !== null) return
    this.#noProgressTimer = this.#o.clock.setTimeout(() => {
      this.#noProgressTimer = null
      this.close(Close.lost, "no-progress")
    }, noProgressMs)
  }

  #disarmNoProgress(): void {
    if (this.#noProgressTimer === null) return
    this.#o.clock.clearTimeout(this.#noProgressTimer)
    this.#noProgressTimer = null
  }

  #fail(code: number, reason: string): void {
    this.close(code, reason)
  }

  #receive(cipher: Bytes): void {
    if (this.#ended) return
    if (cipher.length > maxNoiseMessage) return this.#fail(Close.limit, "size")
    let plain: Bytes
    try {
      plain = this.#o.transport.receive.open(cipher)
    } catch {
      return this.#fail(Close.limit, "protocol")
    }
    const frame = decodeFrame(plain, this.#o.readPins)
    if (frame === null) return this.#fail(Close.limit, "protocol")
    if (this.#modeFirst) {
      if (frame.type !== "mode") return this.#fail(Close.limit, "protocol")
      this.#modeFirst = false
    }
    this.#o.onHeard()
    switch (frame.type) {
      case "data":
        this.#received += cipher.length
        if (Math.floor(this.#received / creditStep) > this.#creditedStep) {
          this.#creditedStep = Math.floor(this.#received / creditStep)
          this.sendControl(encodeCredit(this.#received))
        }
        this.#data(frame)
        break
      case "credit":
        if (frame.total > this.#sent || frame.total < this.#credited) return this.#fail(Close.limit, "protocol")
        if (frame.total > this.#credited) {
          this.#credited = frame.total
          this.#disarmNoProgress()
        }
        break
      case "close":
        this.#remoteClose = { code: frame.code, reason: frame.reason }
        this.#o.socket.close(frame.code, frame.reason)
        return
      default:
        if (this.#o.controls && !this.#o.controls.includes(frame.type)) return this.#fail(Close.limit, "protocol")
        this.#o.onControl(frame)
    }
    if (!this.#ended) this.pump()
  }

  #data(frame: Extract<Frame, { type: "data" }>): void {
    if (frame.first) {
      if (this.#assembly !== null) return this.#fail(Close.limit, "protocol")
      if (frame.total > this.#o.maxReceive) return this.#fail(Close.limit, "size")
      this.#assembly = new Assembly(frame.binary, frame.total)
    } else if (this.#assembly === null || this.#assembly.binary !== frame.binary || frame.chunk.length === 0) {
      // An empty later fragment carries nothing and would hold a reassembly open forever.
      return this.#fail(Close.limit, "protocol")
    }
    const a = this.#assembly
    if (!a.add(frame.chunk)) return this.#fail(Close.limit, "protocol")
    if (this.#assemblyTimer !== null) this.#o.clock.clearTimeout(this.#assemblyTimer)
    this.#assemblyTimer = null
    if (frame.more) {
      this.#assemblyTimer = this.#o.clock.setTimeout(() => this.#fail(Close.lost, "no-progress"), reassemblyMs)
      return
    }
    if (a.length !== a.total) return this.#fail(Close.limit, "protocol")
    this.#assembly = null
    const whole = a.whole()
    if (a.binary) {
      this.#o.onMessage(whole.buffer)
      return
    }
    let text: string
    try {
      text = fromUtf8(whole)
    } catch {
      return this.#fail(Close.limit, "protocol")
    }
    this.#o.onMessage(text)
  }

  #end(end: ChannelEnd): void {
    if (this.#ended) return
    this.#ended = end
    for (const timer of [this.#assemblyTimer, this.#noProgressTimer, this.#pumpTimer]) {
      if (timer !== null) this.#o.clock.clearTimeout(timer)
    }
    this.#assemblyTimer = this.#noProgressTimer = this.#pumpTimer = null
    this.#queue.length = 0
    this.#queued = 0
    this.#o.onEnd(end)
  }
}

/**
 * One message being reassembled, into one buffer that grows as bytes arrive (doubling, never past
 * the declared total, which the first fragment checked against the receive limit). Many small
 * fragments cost their bytes, not an object each (security review 12-09, finding 6).
 */
export class Assembly {
  readonly binary: boolean
  readonly total: number
  length = 0
  #buffer: Uint8Array<ArrayBuffer>

  constructor(binary: boolean, total: number) {
    this.binary = binary
    this.total = total
    this.#buffer = new Uint8Array(Math.min(total, 64 * 1024))
  }

  /** Bytes held for this message. */
  get capacity(): number {
    return this.#buffer.length
  }

  /** Adds a fragment's chunk; false when it would pass the total. */
  add(chunk: Uint8Array): boolean {
    const length = this.length + chunk.length
    if (length > this.total) return false
    if (length > this.#buffer.length) {
      let size = Math.max(this.#buffer.length, 1)
      while (size < length) size *= 2
      const grown = new Uint8Array(Math.min(size, this.total))
      grown.set(this.#buffer.subarray(0, this.length))
      this.#buffer = grown
    }
    this.#buffer.set(chunk, this.length)
    this.length = length
    return true
  }

  /** The whole message, in a buffer exactly `total` long. */
  whole(): Uint8Array<ArrayBuffer> {
    return this.#buffer.length === this.total ? this.#buffer : this.#buffer.slice(0, this.total)
  }
}
