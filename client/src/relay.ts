// SPDX-License-Identifier: GPL-3.0-or-later
// The endpoint side of contract 1 that both roles share: one socket to the relay, its text before
// and after `ready`, and delivery receipts (`ack`) every 256 KiB of binary received.

import { cutReason } from "./close.ts"
import { receiptStep } from "./constants.ts"
import type { Bytes } from "./bytes.ts"

/** What the library needs of a WebSocket: browsers, Node's global WebSocket and `ws` have it. */
export type WebSocketLike = {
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

export type Timer = unknown
export type Clock = {
  now(): number
  setTimeout(fn: () => void, ms: number): Timer
  clearTimeout(timer: Timer): void
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}

const toBytes = (data: unknown): Bytes | null => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const out = new Uint8Array(view.length)
    out.set(view)
    return out
  }
  return null
}

export type Closed = { readonly code: number; readonly reason: string; readonly opened: boolean; readonly ready: boolean }

/**
 * One socket to the relay. Before `ready` it passes text up (`waiting`, `ready …`); after it, the
 * only text it writes is `ack <n>`, and binary goes to `onBinary`, each message counted first so a
 * due receipt is written before anything the handler sends in answer (credit included).
 */
export class RelaySocket {
  readonly #ws: WebSocketLike
  #opened = false
  #ready = false
  #selected = false
  #closed: Closed | null = null
  #received = 0
  #ackedStep = 0
  #onText: (text: string) => void = () => {}
  #onBinary: (bytes: Bytes) => void = () => {}
  #onOpen: () => void = () => {}
  readonly #closeListeners: ((closed: Closed) => void)[] = []

  constructor(ws: WebSocketLike) {
    this.#ws = ws
    ws.binaryType = "arraybuffer"
    if (ws.readyState === 1) this.#opened = true
    ws.addEventListener("open", () => {
      this.#opened = true
      this.#onOpen()
    })
    ws.addEventListener("message", (event) => this.#message(event.data))
    ws.addEventListener("close", (event) => this.#finish(event.code, event.reason ?? ""))
    ws.addEventListener("error", () => {
      // A close event follows; nothing to do here.
    })
  }

  get opened(): boolean {
    return this.#opened
  }
  get ready(): boolean {
    return this.#ready
  }
  get closed(): Closed | null {
    return this.#closed
  }
  get bufferedAmount(): number {
    return this.#ws.bufferedAmount
  }
  get received(): number {
    return this.#received
  }

  onOpen(fn: () => void): void {
    this.#onOpen = fn
    if (this.#opened) queueMicrotask(fn)
  }
  onText(fn: (text: string) => void): void {
    this.#onText = fn
  }
  onBinary(fn: (bytes: Bytes) => void): void {
    this.#onBinary = fn
  }
  onClose(fn: (closed: Closed) => void): void {
    if (this.#closed) {
      const closed = this.#closed
      queueMicrotask(() => fn(closed))
    } else this.#closeListeners.push(fn)
  }

  /** Marks the splice: from here, binary is counted and receipted. */
  markReady(selected = false): void {
    this.#selected = selected
    this.#ready = true
  }

  sendText(text: string): void {
    if (this.#closed === null && this.#ws.readyState === 1) this.#ws.send(text)
  }

  sendBinary(bytes: Bytes): void {
    if (this.#closed === null && this.#ws.readyState === 1) this.#ws.send(bytes)
  }

  close(code: number, reason: string): void {
    if (this.#closed !== null) return
    try {
      this.#ws.close(code, cutReason(reason))
    } catch {
      this.#ws.close()
    }
    // Settle at once with our own code: a closing socket may take a round trip to report.
    this.#finish(code, reason, true)
  }

  #message(data: unknown): void {
    if (this.#closed !== null) return
    if (typeof data === "string") {
      if (this.#ready) {
        if (this.#selected && data.startsWith("ready")) this.close(4006, "protocol")
        // After the splice the relay only ever answers `ping` with `pong`; anything else is
        // ignored, never forwarded to the channel.
        return
      }
      this.#onText(data)
      return
    }
    const bytes = toBytes(data)
    if (bytes === null) return
    if (!this.#ready) {
      // Binary before `ready` can't come from a conforming relay.
      this.close(4006, "early")
      return
    }
    this.#received += bytes.length
    const step = Math.floor(this.#received / receiptStep)
    if (step > this.#ackedStep) {
      this.#ackedStep = step
      this.sendText(`ack ${this.#received}`)
    }
    this.#onBinary(bytes)
  }

  #finish(code: number, reason: string, local = false): void {
    if (this.#closed !== null) return
    this.#closed = { code: local ? code : code, reason, opened: this.#opened, ready: this.#ready }
    const listeners = this.#closeListeners.splice(0)
    for (const fn of listeners) fn(this.#closed)
  }
}

/** `ready rate=… burst=… cap=…` → its numbers; null if it isn't a `ready`. */
export const parseReady = (text: string): Map<string, number> | null => {
  if (text !== "ready" && !text.startsWith("ready ")) return null
  const params = new Map<string, number>()
  for (const word of text.split(" ").slice(1)) {
    const eq = word.indexOf("=")
    if (eq <= 0) continue
    const value = word.slice(eq + 1)
    if (/^\d{1,15}$/.test(value)) params.set(word.slice(0, eq), Number(value))
  }
  return params
}
