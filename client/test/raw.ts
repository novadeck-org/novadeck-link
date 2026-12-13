// SPDX-License-Identifier: GPL-3.0-or-later
// A guest built by hand: knock, `ready`, negotiation and Noise as the library does them; after
// that, the test writes frames itself (to break the rules, or to time its answers).
import { b64u, utf8, type Bytes } from "../src/bytes.ts"
import { decodeFrame, encodeAnswer, encodeData, encodeMode, type Frame } from "../src/frames.ts"
import { initiate } from "../src/handshake.ts"
import { decodePins } from "../src/pins.ts"
import { knockOf } from "../src/host/keys.ts"
import { againMessage, deviceIdOf, encodeToken, wireMessage } from "../src/proofs.ts"
import { RelaySocket } from "../src/relay.ts"
import { drive, origin, slot, type World } from "./fixture.ts"

export type DeviceKey = { readonly publicKey: Uint8Array; readonly privateKey: CryptoKey; readonly id: string }

export const newKey = async (): Promise<DeviceKey> => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  return { publicKey, privateKey: pair.privateKey, id: deviceIdOf(publicKey) }
}

export const sign = async (key: DeviceKey, message: Uint8Array): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, message as Uint8Array<ArrayBuffer>))

export const rawGuest = async (w: World, versions: readonly number[] = [1]) => {
  const socket = new RelaySocket(w.relay.guestSocket(`wss://${slot}.novadeck.link/v1/guest`))
  const ready = new Promise<void>((resolve) => socket.onText((t) => t === "ready host=" + b64u(knockOf(w.hostPublicKey)) && (socket.markReady(true), resolve())))
  socket.onOpen(() => socket.sendText(`open ${b64u(knockOf(w.hostPublicKey))}`))
  await drive(w.clock, ready)
  const established = await drive(
    w.clock,
    initiate(socket, { hostKey: w.hostPublicKey, slot, origin, versions, oldestSafe: 1, clock: w.clock, timeoutMs: 10_000 }),
  )
  const t = established.transport
  const received: Bytes[] = []
  const counted = { data: 0 }
  const frames: Frame[] = []
  /** When each of `frames` arrived (the virtual clock). */
  const times: number[] = []
  const listeners: ((frame: Frame) => void)[] = []
  socket.onBinary((b) => {
    received.push(b)
    const frame = decodeFrame(t.receive.open(b), established.version === 2 ? decodePins : undefined)
    if (frame) {
      frames.push(frame)
      times.push(w.clock.now())
      for (const l of listeners) l(frame)
    }
    if (frame?.type === "data") counted.data += b.length
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.onClose((c) => resolve({ code: c.code, reason: c.reason })))
  let ended: { code: number; reason: string } | null = null
  void closed.then((c) => (ended = c))
  const write = (plain: Bytes) => socket.sendBinary(t.send.seal(plain))
  return {
    socket,
    version: established.version,
    handshakeHash: established.handshakeHash,
    received,
    counted,
    frames,
    times,
    closed,
    /** The close, once it has happened (no waiting). */
    get ended(): { code: number; reason: string } | null {
      return ended
    },
    onFrame: (listener: (frame: Frame) => void) => listeners.push(listener),
    write,
    text: (s: string) => {
      const bytes = utf8(s)
      write(encodeData(true, false, false, bytes.length, bytes))
    },
  }
}

export type RawGuest = Awaited<ReturnType<typeof rawGuest>>

/**
 * A raw guest in wire mode, proven with a device key (a fresh one, registered, unless given),
 * optionally naming the connection it replaces. Unless `answer` is false it answers plain
 * keepalives at once; nonces are left to the test (`answerNonce`). `holdMs` waits that long
 * before the mode and again before the proof (each under its 5 s deadline).
 */
export const provenRawGuest = async (w: World, options: { versions?: readonly number[]; key?: DeviceKey; replaces?: Bytes; answer?: boolean; holdMs?: number } = {}) => {
  const key = options.key ?? (await newKey())
  w.runner.devices.set(key.id, { publicKey: key.publicKey, name: "raw" })
  const g = await rawGuest(w, options.versions)
  if (options.answer !== false) g.onFrame((f) => f.type === "keepalive" && f.nonce === null && g.write(encodeAnswer(null, null)))
  if (options.holdMs) await w.clock.advance(options.holdMs)
  g.write(encodeMode("wire"))
  if (options.holdMs) await w.clock.advance(options.holdMs)
  const signature = await sign(key, wireMessage(g.handshakeHash, options.replaces))
  const provenAt = w.clock.now()
  g.text(JSON.stringify({ token: encodeToken({ deviceId: key.id, signature, ...(options.replaces && { replaces: options.replaces }) }) }))
  await w.clock.advance(200)
  // Onto `g` itself, so its `ended` getter stays live.
  return Object.assign(g, {
    key,
    provenAt,
    /** Sign and send the answer to `nonce`, as the library's guest does. */
    answerNonce: async (nonce: Uint8Array) => g.write(encodeAnswer(nonce, await sign(key, againMessage(nonce, g.handshakeHash)))),
  })
}
