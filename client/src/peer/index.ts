// SPDX-License-Identifier: GPL-3.0-or-later
// The peer role: another computer's runner or app joining a host through its relay, on Node. It
// keeps nothing: the caller holds the host's key and whatever credential the host knows it by,
// and sends that credential inside the channel. The key made here lasts for one connection. It
// ties the caller's credential to this channel, and answers the host's heartbeat.

import { p256 } from "@noble/curves/nist.js"

import { b64u, concat, fromB64u, own, utf8, type Bytes } from "../bytes.ts"
import { SecureChannel, type ChannelEnd } from "../channel.ts"
import { adviseClose, type Ending } from "../close.ts"
import { Close, guest as policy, host as hostPolicy, receiptStep } from "../constants.ts"
import { encodeAnswer, encodeMode } from "../frames.ts"
import { discover } from "../guest/discover.ts"
import { LinkError } from "../guest/error.ts"
import { HandshakeError, initiate } from "../handshake.ts"
import { serializeOrigin } from "../negotiate.ts"
import { Pacer, type RelayRate } from "../pace.ts"
import { hostId, validHostKey } from "../pins.ts"
import { againMessage, deviceIdOf, publicKeyLength, signatureLength, verifyP256 } from "../proofs.ts"
import { realClock, RelaySocket, type Clock, type Timer, type WebSocketLike } from "../relay.ts"

export { LinkError, type LinkErrorKind } from "../guest/error.ts"
export type { Ending } from "../close.ts"
export type { Clock, WebSocketLike } from "../relay.ts"

export type PeerOptions = {
  readonly slot: string
  /** The slot's origin at its relay. */
  readonly origin: string
  /** The host's X25519 public key, or its base64url: only the holder of its secret can answer. */
  readonly hostKey: Uint8Array | string
  /** Opens the socket. On Node, use `ws` with a 2 s `closeTimeout` and no compression. */
  readonly webSocket: (url: string) => WebSocketLike
  /** Ends the attempt, not a connection that is up. */
  readonly signal?: AbortSignal | undefined
  /** How long the relay may take to join this end to the host, once dialled. Default 30 s. */
  readonly timeoutMs?: number
  /** The largest message accepted from the host. Default 40 MiB. */
  readonly maxReceive?: number
  /** Bytes that may wait here to be sent: past it the connection ends, not queues. Default 16 MiB. */
  readonly maxSend?: number
  /** The relay's pair rate and burst. Default: read from `<origin>/version` before dialling. */
  readonly pace?: RelayRate | undefined
  readonly clock?: Clock
}

export type PeerConnection = {
  /** `@novadeck/wire`'s Channel shape. Messages arrive as `string` or `ArrayBuffer`. */
  readonly channel: {
    readonly open: boolean
    send(message: string | Uint8Array): void
    listen(receive: (data: unknown) => void): void
    readonly closed: Promise<void>
    close(): void
  }
  /** Send it with the credential in the first message: the host checks it with `checkPeer`. */
  readonly proof: string
  readonly ended: Promise<Ending>
}

/** A peer's key, proven over one connection: pass it to `HostWireConnection.bind`. */
export type PeerProof = { readonly deviceId: string; readonly publicKey: Uint8Array; readonly peer: true }

const peerMessage = (handshakeHash: Uint8Array): Bytes => concat(utf8("peer"), handshakeHash)

const sign = (secretKey: Uint8Array, message: Uint8Array): Bytes =>
  own(p256.sign(message, secretKey, { prehash: true, lowS: false }))

/**
 * The key a `PeerConnection.proof` proves over the connection with `handshakeHash`, or null. It
 * says only that the peer holds that key, which is new for each connection: who the peer is, the
 * credential beside it says.
 */
export const checkPeer = (proof: string, handshakeHash: Uint8Array): PeerProof | null => {
  if (typeof proof !== "string" || proof.length > 200) return null
  const parts = proof.split(".")
  if (parts.length !== 3 || parts[0] !== "p1") return null
  const publicKey = fromB64u(parts[1]!)
  const signature = fromB64u(parts[2]!)
  if (publicKey?.length !== publicKeyLength || signature?.length !== signatureLength) return null
  if (!verifyP256(publicKey, signature, peerMessage(handshakeHash))) return null
  return { deviceId: deviceIdOf(publicKey), publicKey, peer: true }
}

const defaultMaxSend = 16 * 1024 * 1024

const keyOf = (key: Uint8Array | string): Bytes => {
  const bytes = typeof key === "string" ? fromB64u(key) : own(key)
  if (!bytes || !validHostKey(bytes)) throw new LinkError("bad-link")
  return bytes
}

const defaultTimeoutMs = 30_000

// The relay's splice: knock with the host's id, and wait until the relay pairs the two sockets. A
// relay that never answers, or holds the wait for a host that is away, is given up on.
const splice = (socket: RelaySocket, id: string, signal: AbortSignal | undefined, clock: Clock, timeoutMs: number): Promise<void> =>
  new Promise((resolve, reject) => {
    let settled = false
    let opened = false
    const timer = clock.setTimeout(() => settle(new LinkError("ended", adviseClose(Close.offline, "timeout", opened))), timeoutMs)
    const settle = (error?: LinkError) => {
      if (settled) return
      settled = true
      clock.clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (error === undefined) return resolve()
      reject(error)
      socket.close(error.kind === "protocol" ? Close.limit : Close.normal, error.kind)
    }
    const onAbort = () => settle(new LinkError("aborted"))
    if (signal?.aborted) return onAbort()
    signal?.addEventListener("abort", onAbort, { once: true })
    socket.onOpen(() => {
      opened = true
      if (!settled) socket.sendText(`open ${id}`)
    })
    socket.onText((text) => {
      if (settled || text === "waiting" || !text.startsWith("ready")) return
      if (text !== `ready host=${id}`) return settle(new LinkError("protocol"))
      socket.markReady(true)
      settle()
    })
    socket.onClose(({ code, reason, opened }) => settle(new LinkError("ended", adviseClose(code, reason, opened))))
  })

// Why a handshake failed, as the guest role words it.
const handshakeFailed = (error: unknown): unknown => {
  if (!(error instanceof HandshakeError)) return error
  if (error.kind === "handshake") return new LinkError("handshake")
  if (error.kind === "update-host" || error.kind === "update-page")
    return new LinkError("ended", { code: Close.update, reason: error.kind, advice: error.kind })
  const { closed } = error
  // The host couldn't read the first message: the key isn't this host's.
  if (closed?.code === Close.limit && closed.reason.startsWith("handshake")) return new LinkError("handshake")
  return new LinkError("ended", closed ? adviseClose(closed.code, closed.reason, true) : adviseClose(Close.lost, "timeout", true))
}

/** Joins the host that holds `hostKey`'s secret, as a wire connection. Rejects with `LinkError`. */
export const openPeer = async (options: PeerOptions): Promise<PeerConnection> => {
  const { slot, signal } = options
  const clock = options.clock ?? realClock
  const hostKey = keyOf(options.hostKey)
  const origin = serializeOrigin(options.origin)
  if (origin === null) throw new LinkError("bad-link")
  const rate = options.pace ?? (await discover(origin, slot, signal, "cors")).rate
  if (signal?.aborted) throw new LinkError("aborted")
  const pacer = new Pacer(rate, clock)
  // As the host refuses a relay: with less than this, a message might never fit.
  if (!(pacer.budget >= receiptStep)) throw new LinkError("ended", adviseClose(Close.update, "relay-limits", true))
  let ws: WebSocketLike
  try {
    ws = options.webSocket(`${origin.replace(/^http/, "ws")}/v1/guest`)
  } catch {
    throw new LinkError("ended", adviseClose(1006, "", false))
  }
  const socket = new RelaySocket(ws)
  await splice(socket, hostId(hostKey), signal, clock, options.timeoutMs ?? defaultTimeoutMs)

  const onAbort = () => socket.close(Close.normal, "aborted")
  signal?.addEventListener("abort", onAbort, { once: true })
  let established
  try {
    if (signal?.aborted) onAbort()
    established = await initiate(socket, { hostKey, slot, origin, versions: [2], oldestSafe: 2, clock, timeoutMs: 10_000 })
  } catch (error) {
    throw signal?.aborted ? new LinkError("aborted") : handshakeFailed(error)
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
  const { handshakeHash, transport } = established
  const maxSend = options.maxSend ?? defaultMaxSend

  const secretKey = p256.utils.randomSecretKey()
  const publicKey = p256.getPublicKey(secretKey, false)
  const listeners: ((data: unknown) => void)[] = []
  const inbox: (string | ArrayBuffer)[] = []
  const ended = Promise.withResolvers<Ending>()
  let lastHeard = clock.now()
  let silence: Timer | null = null
  const secure = new SecureChannel({
    socket,
    transport,
    clock,
    maxReceive: options.maxReceive ?? policy.maxReceive,
    pacer,
    // No pins: they are for phones, which look for a host by them. A peer knows its one host.
    controls: ["keepalive"],
    onMessage: (data) => {
      if (listeners.length === 0) inbox.push(data)
      else for (const listen of listeners) listen(data)
    },
    onHeard: () => {
      lastHeard = clock.now()
    },
    onControl: (frame) => {
      if (frame.type !== "keepalive") return
      const { nonce } = frame
      secure.sendControl(encodeAnswer(nonce, nonce && sign(secretKey, againMessage(nonce, handshakeHash))))
    },
    onEnd: (end: ChannelEnd) => {
      if (silence !== null) clock.clearTimeout(silence)
      ended.resolve(
        end.by === "local" && end.code === Close.normal
          ? { code: end.code, reason: end.reason, advice: "closed" }
          : adviseClose(end.code, end.reason, true, end.by === "remote"),
      )
    },
  })
  // A computer waking from sleep first hears what waited while it slept.
  const watch = (delay: number, late: boolean) => {
    const due = clock.now() + delay
    silence = clock.setTimeout(() => {
      const now = clock.now()
      if (!late && now - due > policy.lateGraceMs) return watch(policy.lateGraceMs, true)
      const quiet = now - lastHeard
      if (quiet >= policy.silenceMs) secure.close(Close.lost, "heartbeat")
      else watch(policy.silenceMs - quiet, false)
    }, delay)
  }
  watch(policy.silenceMs, false)
  secure.sendControl(encodeMode("wire"))

  return {
    channel: {
      get open() {
        return secure.ended === null
      },
      send: (message) => {
        const length = typeof message === "string" ? utf8(message).length : message.length
        if (length > hostPolicy.maxReceive) return secure.close(Close.limit, "size")
        if (secure.queued + length > maxSend) return secure.close(Close.limit, "budget")
        secure.send(message)
      },
      listen: (receive) => {
        listeners.push(receive)
        for (const data of inbox.splice(0)) receive(data)
      },
      closed: ended.promise.then(() => {}),
      close: () => secure.close(Close.normal, ""),
    },
    proof: ["p1", b64u(publicKey), b64u(sign(secretKey, peerMessage(handshakeHash)))].join("."),
    ended: ended.promise,
  }
}
