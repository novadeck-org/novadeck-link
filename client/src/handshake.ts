// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 §2.1–2.2: negotiation, then Noise NK, on a relay socket that has seen `ready`.

import type { Bytes } from "./bytes.ts"
import { Close } from "./constants.ts"
import {
  acceptSelection,
  decodeOffer,
  decodeSelection,
  encodeOffer,
  encodeSelection,
  prologue,
  select,
} from "./negotiate.ts"
import { Initiator, NoiseError, Responder, type KeyPair, type Transport } from "./noise.ts"
import type { Clock, Closed, RelaySocket } from "./relay.ts"

export class HandshakeError extends Error {
  override name = "HandshakeError"
  readonly kind: "closed" | "timeout" | "update-page" | "update-host" | "handshake" | "protocol"
  readonly closed: Closed | undefined
  constructor(kind: HandshakeError["kind"], closed?: Closed) {
    super(kind)
    this.kind = kind
    this.closed = closed
  }
}

/** Reads binary messages one at a time; rejects when the socket closes or the deadline passes. */
const reader = (socket: RelaySocket, clock: Clock, deadlineAt: number) => {
  const inbox: Bytes[] = []
  let waiter: { resolve: (b: Bytes) => void; reject: (e: Error) => void } | null = null
  let failure: HandshakeError | null = null
  socket.onBinary((bytes) => {
    if (waiter) {
      const w = waiter
      waiter = null
      w.resolve(bytes)
    } else inbox.push(bytes)
  })
  const fail = (error: HandshakeError) => {
    failure ??= error
    if (waiter) {
      const w = waiter
      waiter = null
      w.reject(failure)
    }
  }
  socket.onClose((closed) => fail(new HandshakeError("closed", closed)))
  const timer = clock.setTimeout(() => {
    fail(new HandshakeError("timeout"))
    socket.close(Close.lost, "timeout")
  }, Math.max(0, deadlineAt - clock.now()))
  return {
    next: (): Promise<Bytes> => {
      if (failure) return Promise.reject(failure)
      const queued = inbox.shift()
      if (queued) return Promise.resolve(queued)
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject }
      })
    },
    done: () => clock.clearTimeout(timer),
  }
}

export type Established = { readonly transport: Transport; readonly version: number; readonly handshakeHash: Bytes }

/** The guest: offer, check the selection, then `-> e, es` / `<- e, ee`. */
export const initiate = async (
  socket: RelaySocket,
  options: {
    readonly hostKey: Uint8Array
    readonly slot: string
    readonly origin: string
    readonly versions: readonly number[]
    readonly oldestSafe: number
    readonly clock: Clock
    readonly timeoutMs: number
    readonly ephemeral?: KeyPair
  },
): Promise<Established> => {
  const read = reader(socket, options.clock, options.clock.now() + options.timeoutMs)
  try {
    const offer = encodeOffer(options.versions)
    socket.sendBinary(offer)
    const selectionBytes = await read.next()
    const selection = decodeSelection(selectionBytes)
    if (selection === null) {
      socket.close(Close.limit, "protocol")
      throw new HandshakeError("protocol")
    }
    if (!acceptSelection(selection, options.versions, options.oldestSafe)) {
      socket.close(Close.update, "update-host")
      throw new HandshakeError("update-host")
    }
    const initiator = new Initiator(prologue(offer, selectionBytes, options.slot, options.origin), options.hostKey, options.ephemeral)
    socket.sendBinary(initiator.writeMessage1())
    const message2 = await read.next()
    try {
      if (message2.length !== noiseMessageLength) throw new NoiseError("length")
      const { payload, transport } = initiator.readMessage2(message2)
      if (payload.length !== 0) throw new NoiseError("payload")
      return { transport, version: selection, handshakeHash: transport.handshakeHash }
    } catch (error) {
      if (!(error instanceof NoiseError)) throw error
      socket.close(Close.limit, "handshake")
      throw new HandshakeError("handshake")
    }
  } catch (error) {
    if (
      error instanceof HandshakeError &&
      error.kind === "closed" &&
      error.closed?.code === Close.update &&
      (error.closed.reason.startsWith("update-host") || error.closed.reason.startsWith("update-page"))
    ) {
      throw new HandshakeError(error.closed.reason.startsWith("update-host") ? "update-host" : "update-page", error.closed)
    }
    throw error
  } finally {
    read.done()
  }
}

// Both Noise messages carry an ephemeral key (32 bytes) and an empty payload's tag (16): checked
// before any cryptography, so a peer can't make it work on a message of its own size (review 12-09).
const noiseMessageLength = 32 + 16

/** The host: read the offer, select or close 4005, then the Noise responder. */
export const respond = async (
  socket: RelaySocket,
  options: {
    readonly hostKey: KeyPair
    readonly slot: string
    readonly origin: string
    readonly versions: readonly number[]
    readonly oldestSafe: number
    readonly clock: Clock
    readonly deadlineAt: number
    readonly ephemeral?: KeyPair
  },
): Promise<Established> => {
  const read = reader(socket, options.clock, options.deadlineAt)
  try {
    const offerBytes = await read.next()
    const offer = decodeOffer(offerBytes)
    if (offer === null) {
      socket.close(Close.limit, "protocol")
      throw new HandshakeError("protocol")
    }
    const choice = select(offer, options.versions, options.oldestSafe)
    if ("refuse" in choice) {
      // Before Noise, before any code is spent; the reason says which side needs the update.
      socket.close(Close.update, choice.refuse)
      throw new HandshakeError(choice.refuse)
    }
    const selectionBytes = encodeSelection(choice.version)
    socket.sendBinary(selectionBytes)
    const responder = new Responder(prologue(offerBytes, selectionBytes, options.slot, options.origin), options.hostKey, options.ephemeral)
    const message1 = await read.next()
    try {
      if (message1.length !== noiseMessageLength) throw new NoiseError("length")
      const payload = responder.readMessage1(message1)
      if (payload.length !== 0) throw new NoiseError("payload")
      const { message, transport } = responder.writeMessage2()
      socket.sendBinary(message)
      return { transport, version: choice.version, handshakeHash: transport.handshakeHash }
    } catch (error) {
      if (!(error instanceof NoiseError)) throw error
      socket.close(Close.limit, "handshake")
      throw new HandshakeError("handshake")
    }
  } finally {
    read.done()
  }
}
