// SPDX-License-Identifier: GPL-3.0-or-later
// The host against a hand-driven guest that breaks the rules on purpose.
import assert from "node:assert/strict"
import { test } from "node:test"

import { b64u, utf8, type Bytes } from "../src/bytes.ts"
import { decodeFrame, encodeAnswer, encodeClose, encodeCredit, encodeData, encodeKeepalive, encodeMode, type Frame } from "../src/frames.ts"
import { initiate } from "../src/handshake.ts"
import { knockOf } from "../src/host/keys.ts"
import { deviceIdOf, encodeToken, wireMessage } from "../src/proofs.ts"
import { RelaySocket } from "../src/relay.ts"
import { drive, slot, origin, world, type World } from "./fixture.ts"

const newKey = async () => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  return { publicKey, privateKey: pair.privateKey, id: deviceIdOf(publicKey) }
}

/** A guest built by hand: knock, `ready`, negotiation and Noise as the library does them; after
 *  that, the test writes frames itself. */
const rawGuest = async (w: World) => {
  const socket = new RelaySocket(w.relay.guestSocket(`wss://${slot}.novadeck.link/r1/guest`))
  const ready = new Promise<void>((resolve) => socket.onText((t) => t.startsWith("ready") && (socket.markReady(), resolve())))
  socket.onOpen(() => socket.sendText(`knock ${b64u(knockOf(w.hostPublicKey))}`))
  await drive(w.clock, ready)
  const established = await drive(
    w.clock,
    initiate(socket, { hostKey: w.hostPublicKey, slot, origin, versions: [1], oldestSafe: 1, clock: w.clock, timeoutMs: 10_000 }),
  )
  const t = established.transport
  const received: Bytes[] = []
  const counted = { data: 0 }
  const frames: Frame[] = []
  socket.onBinary((b) => {
    received.push(b)
    const frame = decodeFrame(t.receive.open(b))
    if (frame) frames.push(frame)
    if (frame?.type === "data") counted.data += b.length
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.onClose((c) => resolve({ code: c.code, reason: c.reason })))
  return {
    socket,
    handshakeHash: established.handshakeHash,
    received,
    counted,
    frames,
    closed,
    write: (plain: Bytes) => socket.sendBinary(t.send.seal(plain)),
    text: (s: string) => {
      const bytes = utf8(s)
      socket.sendBinary(t.send.seal(encodeData(true, false, false, bytes.length, bytes)))
    },
  }
}

/** A raw guest in wire mode, proven with a registered device key. */
const provenRawGuest = async (w: World) => {
  const key = await newKey()
  w.runner.devices.set(key.id, { publicKey: key.publicKey, name: "raw" })
  const g = await rawGuest(w)
  g.write(encodeMode("wire"))
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, wireMessage(g.handshakeHash)))
  g.text(JSON.stringify({ token: encodeToken({ deviceId: key.id, signature }) }))
  await w.clock.advance(200)
  return g
}

test("a guest that keeps sending but never answers the nonce is closed at the 120 s deadline", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  const p = w.relay.pairs.at(-1)!
  let nonceAt = 0
  let closed: { code: number; reason: string } | null = null
  void g.closed.then((c) => (closed = c))
  for (let t = 0; t < 400 && closed === null; t++) {
    if (nonceAt === 0 && p.stats.hostWrites.includes(49)) nonceAt = w.clock.now()
    if (t % 10 === 0) g.text("quiet") // traffic every 10 s: the host never goes quiet on it
    await w.clock.advance(1000)
  }
  assert.ok(nonceAt > 0, "a nonce was sent")
  assert.deepEqual(closed, { code: 4008, reason: "heartbeat" })
  const after = w.clock.now() - nonceAt
  assert.ok(after >= 119_000 && after <= 122_000, `closed ${after} ms after the nonce`)
})

test("credit beyond the bytes actually sent closes the channel", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.write(encodeCredit(10 * 1024 * 1024))
  const closed = await drive(w.clock, g.closed, 5_000)
  assert.deepEqual(closed, { code: 4006, reason: "protocol" })
})

test("no mode frame within 10 s of ready: closed", async () => {
  const w = world()
  const g = await rawGuest(w)
  const start = w.clock.now()
  const closed = await drive(w.clock, g.closed, 20_000)
  assert.equal(closed.code, 4008)
  assert.ok(w.clock.now() - start <= 10_500)
})

test("a mode but no proof within 10 s more: closed", async () => {
  const w = world()
  const g = await rawGuest(w)
  g.write(encodeMode("wire"))
  const closed = await drive(w.clock, g.closed, 20_000)
  assert.equal(closed.code, 4008)
  assert.equal(w.host.count.wire, 0)
})

test("a first frame that isn't the mode is refused", async () => {
  const w = world()
  const g = await rawGuest(w)
  g.text("hello")
  const closed = await drive(w.clock, g.closed, 5_000)
  assert.deepEqual(closed, { code: 4006, reason: "protocol" })
})

test("a message over the host's 256 KiB receive limit closes with 4006 size", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.write(encodeData(true, true, true, 256 * 1024 + 1, new Uint8Array(100)))
  const closed = await drive(w.clock, g.closed, 5_000)
  assert.deepEqual(closed, { code: 4006, reason: "size" })
})

test("a forged or replayed frame fails its tag and closes the channel", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.socket.sendBinary(new Uint8Array(40) as Bytes)
  const closed = await drive(w.clock, g.closed, 5_000)
  assert.deepEqual(closed, { code: 4006, reason: "protocol" })
})

test("a wire token signed over another connection's hash is refused", async () => {
  const w = world()
  const key = await newKey()
  w.runner.devices.set(key.id, { publicKey: key.publicKey, name: "raw" })
  const g = await rawGuest(w)
  g.write(encodeMode("wire"))
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, wireMessage(new Uint8Array(32))))
  g.text(JSON.stringify({ token: encodeToken({ deviceId: key.id, signature }) }))
  await w.clock.advance(500)
  assert.equal(w.runner.wireConnections.at(-1)?.verdict, false)
  assert.equal(w.host.count.wire, 1, "unbound, waiting out its proof deadline")
  await w.clock.advance(11_000)
  assert.equal(w.host.count.wire, 0)
})

test("a sender blocked on a remainder too small for a fragment gives up after 60 s without progress", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  const p = w.relay.pairs.at(-1)!
  // Credit what came so far, then never again: one 2 MiB message goes out as 16 full fragments
  // (16 × 65,535 = 1 MiB − 16), and the 16 bytes left are too few for another.
  g.write(encodeCredit(g.counted.data))
  await w.clock.advance(100)
  const before = p.stats.hostWrites.length
  g.text("one 2097152")
  const start = w.clock.now()
  let closed: { code: number; reason: string } | null = null
  void g.closed.then((c) => (closed = c))
  for (let t = 0; t < 80 && closed === null; t++) {
    if (t % 10 === 0) g.text("quiet")
    await w.clock.advance(1000)
  }
  const data = p.stats.hostWrites.slice(before).filter((x) => typeof x === "number" && x !== 17 && x !== 49 && x !== 30) // keepalives, and the close frame "no-progress"
  assert.deepEqual(data, new Array(16).fill(65535))
  assert.deepEqual(closed, { code: 4008, reason: "no-progress" })
  const after = w.clock.now() - start
  assert.ok(after >= 60_000 && after <= 62_000, `after ${after} ms`)
})

test("credit that advances resets the no-progress deadline", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.text("download 2097152")
  // Credit a little every 40 s: never 60 s without progress, so it never closes on it.
  let credited = 0
  let closed: { code: number; reason: string } | null = null
  void g.closed.then((c) => (closed = c))
  for (let t = 1; t <= 150 && closed === null; t++) {
    await w.clock.advance(1000)
    if (t % 10 === 0) g.text("quiet")
    if (t % 40 === 0) {
      credited += 65535
      g.write(encodeCredit(credited))
    }
  }
  assert.equal(closed, null)
})

test("the host's per-connection budget: past it the connection closes 4006 with a retry", async () => {
  const w = world({ maxSend: 1024 * 1024 })
  const g = await provenRawGuest(w)
  g.text("download 4194304")
  const closed = await drive(w.clock, g.closed, 5_000)
  assert.equal(closed.code, 4006)
  assert.match(closed.reason, /^budget retry=\d+$/)
})

test("the aggregate budget closes the connection with the most queued bytes", async () => {
  const w = world({ aggregateBudget: 3 * 1024 * 1024 })
  const a = await provenRawGuest(w)
  const b = await provenRawGuest(w)
  let aClosed: { code: number; reason: string } | null = null
  let bClosed: { code: number; reason: string } | null = null
  void a.closed.then((c) => (aClosed = c))
  void b.closed.then((c) => (bClosed = c))
  a.text("download 2621440") // 2.5 MiB queued on a, never credited
  await w.clock.advance(500)
  b.text("download 1048576") // 1 MiB more would pass 3 MiB in all
  await w.clock.advance(500)
  assert.equal((aClosed as { code: number } | null)?.code, 4006, "the biggest queue went")
  assert.equal(bClosed, null)
})

// Review §4: error paths the suite didn't exercise, and L5/L10/L13.

const closedWith = async (w: World, g: Awaited<ReturnType<typeof rawGuest>>, ms = 5_000) => drive(w.clock, g.closed, ms)

test("L5: a credit frame before the mode closes 4006 protocol", async () => {
  const w = world()
  const g = await rawGuest(w)
  g.write(encodeCredit(0))
  assert.deepEqual(await closedWith(w, g), { code: 4006, reason: "protocol" })
})

test("L13: a keepalive from the guest (a host-only frame) closes 4006 protocol", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.write(encodeKeepalive(null))
  assert.deepEqual(await closedWith(w, g), { code: 4006, reason: "protocol" })
})

test("L10: an empty fragment after the first closes 4006 protocol", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.write(encodeData(true, true, true, 10, new Uint8Array(5)))
  g.write(encodeData(false, true, true, 0, new Uint8Array(0)))
  assert.deepEqual(await closedWith(w, g), { code: 4006, reason: "protocol" })
})

test("a kind that changes mid-message, a first while one is open, invalid UTF-8: each 4006 protocol", async () => {
  for (const frames of [
    [encodeData(true, true, true, 10, new Uint8Array(5)), encodeData(false, false, false, 0, new Uint8Array(5))],
    [encodeData(true, true, true, 10, new Uint8Array(5)), encodeData(true, false, true, 5, new Uint8Array(5))],
    [encodeData(true, false, false, 2, new Uint8Array([0xc3, 0x28]))],
  ]) {
    const w = world()
    const g = await provenRawGuest(w)
    for (const f of frames) g.write(f)
    assert.deepEqual(await closedWith(w, g), { code: 4006, reason: "protocol" })
  }
})

test("credit below an earlier credit closes 4006 protocol", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.text("download 524288")
  await w.clock.advance(500)
  g.write(encodeCredit(g.counted.data))
  await w.clock.advance(100)
  g.write(encodeCredit(g.counted.data - 1))
  assert.deepEqual(await closedWith(w, g), { code: 4006, reason: "protocol" })
})

test("receive no-progress: a message left open 60 s, with other frames still coming, closes 4008", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.write(encodeData(true, true, true, 1000, new Uint8Array(10)))
  const start = w.clock.now()
  let closed: { code: number; reason: string } | null = null
  void g.closed.then((c) => (closed = c))
  for (let t = 0; t < 80 && closed === null; t++) {
    if (t % 10 === 0) g.write(encodeCredit(g.counted.data)) // heard, but the message doesn't move
    await w.clock.advance(1000)
  }
  assert.deepEqual(closed, { code: 4008, reason: "no-progress" })
  const after = w.clock.now() - start
  assert.ok(after >= 60_000 && after <= 62_000, `after ${after} ms`)
})

test("a nonce answered with a bad signature closes 4008 proof", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  let nonce: Uint8Array | null = null
  for (let t = 0; t < 200 && nonce === null; t++) {
    if (t % 10 === 0) g.text("quiet")
    await w.clock.advance(1000)
    const k = g.frames.find((f): f is Extract<Frame, { type: "keepalive" }> => f.type === "keepalive" && f.nonce !== null)
    if (k) nonce = k.nonce
  }
  assert.ok(nonce, "a nonce came")
  g.write(encodeAnswer(nonce, new Uint8Array(64).fill(7)))
  assert.deepEqual(await closedWith(w, g), { code: 4008, reason: "proof" })
})

test("the authenticated close frame's code wins over the socket's", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  g.write(encodeClose(4002, "signed-out"))
  g.socket.close(1000, "")
  await w.clock.advance(500)
  const closed = w.events.filter((e) => e.type === "closed").at(-1) as { code: number; reason: string; by: string } | undefined
  assert.deepEqual(closed && { code: closed.code, reason: closed.reason }, { code: 4002, reason: "signed-out" })
})

test("the guest's own receive limit: a host message over it closes 4006 size", async () => {
  const w = world()
  const { guest } = await w.guest({ maxReceive: 1024 * 1024 })
  w.runner.codes.add("c")
  await drive(w.clock, guest.signIn({ code: "c", name: "n" }))
  const c = await drive(w.clock, guest.connect())
  c.channel.listen(() => {})
  c.channel.send(JSON.stringify({ token: c.token }))
  await w.clock.advance(200)
  c.channel.send(`one ${2 * 1024 * 1024}`)
  const ending = await drive(w.clock, c.ended, 10_000)
  assert.deepEqual({ code: ending.code, reason: ending.reason }, { code: 4006, reason: "size" })
})
