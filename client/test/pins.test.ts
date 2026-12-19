// SPDX-License-Identifier: GPL-3.0-or-later
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"
import { x25519 } from "@noble/curves/ed25519.js"
import { decodeEnvelope, encodeEnvelope } from "../src/bootstrap.ts"
import { b64u, concat, fromHex, fromUtf8 } from "../src/bytes.ts"
import { localBuffer } from "../src/constants.ts"
import { decodeFrame, encodeData, encodeMode } from "../src/frames.ts"
import { decodeOffer } from "../src/negotiate.ts"
import { decodePins, encodePins, type PinSet } from "../src/pins.ts"
import { bootstrapMessage, signInMessage } from "../src/proofs.ts"
import { pair, world } from "./fixture.ts"
import { newKey, provenRawGuest, rawGuest, sign, type RawGuest } from "./raw.ts"

const versions = [1, 2]
const uuid = (n: number) => `01234567-abcd-4567-8123-${n.toString().padStart(12, "0")}`
const runnerId = uuid(0)
const key = (n: number) => {
  const bytes = new Uint8Array(32)
  new DataView(bytes.buffer).setUint16(0, n)
  bytes[2] = 9
  return bytes
}
const peer = { hostKey: key(2), runnerId: uuid(2) }
const many = (n: number, d: number) => ({
  add: Array.from({ length: n }, (_, i) => ({ hostKey: key(10 + i), runnerId: uuid(i) })),
  drop: Array.from({ length: d }, (_, i) => key(100 + i)),
})
const views = (g: RawGuest) => g.frames.flatMap((f) => f.type === "pins" ? [f.view] : [])

test("pins fit in one Noise message at both limits, with no trailing or missing bytes", () => {
  for (const view of [many(1, 0), many(65, 1024)]) {
    const bytes = encodePins(view)
    assert.equal(bytes.length, view.add.length === 1 ? 72 : 37192)
    assert.deepEqual(decodePins(bytes), view)
    assert.equal(decodeFrame(bytes), null, "channel 1 and host reject 07")
    assert.equal(decodePins(bytes.slice(0, -1)), null)
    assert.equal(decodePins(concat(bytes, new Uint8Array(1))), null)
    for (const header of [[7, 0, 0, 0], [7, 66, 0, 0], [7, 1, 4, 1], [6, 1, 0, 0]]) {
      bytes.set(header)
      assert.equal(decodePins(bytes), null)
    }
  }
  for (const view of [many(0, 1), many(66, 0), many(1, 1025)]) assert.throws(() => encodePins(view))
})

test("both encoders and readers reject noncanonical keys and every low-order point", () => {
  for (const point of [
    "00".repeat(32), "01" + "00".repeat(31),
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    "ec" + "ff".repeat(30) + "7f",
  ]) {
    assert.throws(() => x25519.getSharedSecret(key(9), fromHex(point)))
    const view = many(1, 0)
    assert.throws(() => encodePins({ ...view, drop: [fromHex(point)] }))
    const bytes = encodePins(view)
    bytes.set(fromHex(point), 4)
    assert.equal(decodePins(bytes), null)
  }
  for (const alias of ["ed" + "ff".repeat(30) + "7f", "ff".repeat(31) + "7f", "09" + "00".repeat(30) + "80"]) {
    assert.throws(() => encodePins({ add: [{ runnerId, hostKey: fromHex(alias) }], drop: [] }))
  }
})

test("the self row is special, peers and drops are ordered and all identities unique", () => {
  const bytes = encodePins(many(3, 2))
  for (const [at, replacement] of [
    [36, new Uint8Array([65])], [36, new Uint8Array([255])], [36 + 68, bytes.slice(36, 72)],
    [72, key(10)], [72, key(15)], [208, key(11)], [208, key(101)], [208, key(102)],
  ] as const) {
    const bad = bytes.slice()
    bad.set(replacement, at)
    assert.equal(decodePins(bad), null, String(at))
  }
  bytes.set(key(512), 4)
  assert.ok(decodePins(bytes))
})

const poolWorld = () => {
  const calls: string[] = []
  const pool = { runnerId, pins(id: string): PinSet { calls.push(id); return view } }
  const w = world({ pool })
  const self = { runnerId, hostKey: w.hostPublicKey }
  let view: PinSet = { add: [self], drop: [] }
  return { w, self, calls, pool, set: (next: PinSet) => { view = next } }
}

test("the guest offers only channel 2 and receives the initial pins", async () => {
  const { w, calls } = poolWorld()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  const offer = w.relay.pairs[0]!.guest.sentLog.find((message) => message instanceof Uint8Array)
  assert.ok(offer)
  assert.deepEqual(decodeOffer(offer), [2])
  assert.equal(device.state, "active")
  assert.ok(w.runner.devices.has(device.id))
  assert.deepEqual(calls, [device.id])
})

test("channel 2 is opt-in at both ends, and no guest can send pins", async () => {
  assert.equal((await provenRawGuest(world({ pool: false }), { versions })).version, 1)
  const { w, calls } = poolWorld()
  const old = await provenRawGuest(w)
  w.host.refreshPins()
  assert.equal(old.version, 1)
  assert.deepEqual(calls, [])
  const g = await provenRawGuest(w, { versions })
  assert.equal(g.version, 2)
  assert.deepEqual(g.frames.map((f) => f.type), ["pins", "data"])
  assert.deepEqual(calls, [g.key.id])
  for (const guest of [g, old]) {
    guest.write(encodePins(many(1, 0)))
    await w.clock.advance(200)
    assert.deepEqual(guest.ended, { code: 4006, reason: "protocol" })
  }
})

for (const commit of [true, false]) test(`a vote fences a stalled refresh until durable ${commit ? "commit" : "abort"}`, async () => {
  const { w, calls, self, set } = poolWorld()
  const g = await provenRawGuest(w, { versions })
  const socket = w.relay.pairs[0]!.host
  socket.pending = localBuffer
  set({ add: [self, peer], drop: [] })
  w.host.refreshPins()
  w.host.refreshPins(g.key.id)
  w.host.fencePins()
  socket.pending = 0
  await w.clock.advance(61_000)
  const rejected = await provenRawGuest(w, { versions, key: g.key, replaces: g.handshakeHash })
  assert.deepEqual(rejected.ended, { code: 1001, reason: "off" })
  assert.deepEqual(views(rejected), [])
  assert.equal(g.ended, null)
  g.text("still here")
  w.host.refreshPins()
  await w.clock.advance(100)
  assert.deepEqual(calls, [g.key.id])
  assert.equal(views(g).length, 1)
  assert.equal(fromUtf8(g.frames.filter((f) => f.type === "data").at(-1)!.chunk), "still here")
  const final = commit ? { add: [self], drop: [peer.hostKey] } : { add: [self, peer], drop: [] }
  set(final)
  w.host.resumePins()
  w.host.refreshPins("elsewhere")
  assert.equal(calls.length, 2)
  w.host.refreshPins()
  w.host.fencePins() // the just-written view is already on the socket
  await w.clock.advance(100)
  assert.deepEqual(views(g), [{ add: [self], drop: [] }, final])
  w.host.closeDevice(g.key.id)
  await w.clock.advance(100)
  assert.deepEqual(g.ended, { code: 4002, reason: "revoked" })
})

test("closing every device closes the phones that are bound", async () => {
  const { w } = poolWorld()
  const g = await provenRawGuest(w, { versions })
  assert.equal(g.ended, null)
  w.host.closeDevices()
  await w.clock.advance(100)
  assert.deepEqual(g.ended, { code: 1001, reason: "off" })
})

test("a restored fence and a reentrant fence inside the initial snapshot callback both prevent its write", async () => {
  const { w, self, pool } = poolWorld()
  w.host.fencePins()
  assert.deepEqual((await provenRawGuest(w, { versions })).ended, { code: 1001, reason: "off" })
  w.host.resumePins()
  pool.pins = () => {
    w.host.fencePins()
    return { add: [self, peer], drop: [] }
  }
  const g = await provenRawGuest(w, { versions })
  w.host.resumePins()
  await w.clock.advance(100)
  assert.deepEqual(g.ended, { code: 1001, reason: "off" })
  assert.deepEqual(views(g), [])
})

test("broken or swapped host snapshots fail closed without a positive bind", async () => {
  for (const mode of ["throw", "key", "uuid", "overlap"]) {
    const { w, self, pool } = poolWorld()
    pool.pins = () => {
      if (mode === "throw") throw new Error("storage")
      if (mode === "key") return { add: [{ ...self, hostKey: peer.hostKey }], drop: [] }
      if (mode === "uuid") return { add: [{ ...self, runnerId: peer.runnerId }], drop: [] }
      return { add: [self], drop: [self.hostKey] }
    }
    const g = await provenRawGuest(w, { versions })
    assert.deepEqual(g.ended, { code: 4006, reason: "error" })
    assert.deepEqual(g.frames.map(f => f.type), ["close"])
    assert.ok(!w.events.some((e) => e.type === "bound"))
  }
})

test("bootstrap sign-in and hello bind before success, revocation never binds", async () => {
  const { w, self, set } = poolWorld()
  const device = await newKey()
  w.runner.codes.add("pair")
  for (const op of ["sign-in", "hello", "revoked", "old"] as const) {
    const g = await rawGuest(w, op === "old" ? [1] : versions)
    g.write(encodeMode("bootstrap"))
    const proof = op === "sign-in" ? signInMessage : bootstrapMessage
    const signature = b64u(await sign(device, proof(g.handshakeHash)))
    if (op === "revoked") w.runner.bootstrap.device = () => ({ refused: "revoked" })
    const body = encodeEnvelope(op === "sign-in"
      ? { id: 1, op, signature, name: "test", code: "pair", publicKey: b64u(device.publicKey) }
      : { id: 1, op: "hello", signature, device: device.id })
    g.write(encodeData(true, false, true, body.length, body))
    await w.clock.advance(200)
    const reply = decodeEnvelope(g.frames.find(f => f.type === "data")!.chunk.slice().buffer)!.header
    if (op === "old" || op === "revoked") {
      assert.equal(reply["refused"], op === "old" ? "refused" : "revoked")
      assert.deepEqual(views(g), [])
    } else {
      assert.equal(reply["ok"], true)
      assert.deepEqual(g.frames.map(f => f.type), ["pins", "data"])
      if (op === "hello") {
        set({ add: [self, peer], drop: [] })
        w.host.refreshPins(device.id)
        await w.clock.advance(100)
        assert.deepEqual(views(g).at(-1)?.add, [self, peer])
      }
    }
  }
})

test("a delayed refresh reads the latest view exactly once and only on the matching device", async () => {
  const { w, self, calls, set } = poolWorld()
  const first = await provenRawGuest(w, { versions })
  const other = await provenRawGuest(w, { versions })
  const socket = w.relay.pairs[0]!.host
  socket.pending = localBuffer
  set({ add: [self, peer], drop: [] })
  w.host.refreshPins(first.key.id)
  await w.clock.advance(80)
  set({ add: [self], drop: [peer.hostKey] })
  w.host.refreshPins(first.key.id)
  socket.pending = 0
  await w.clock.advance(100)
  assert.deepEqual(calls, [first.key.id, other.key.id, first.key.id])
  assert.deepEqual(views(first), [{ add: [self], drop: [] }, { add: [self], drop: [peer.hostKey] }])
  assert.equal(views(other).length, 1)
})

test("a vote during asynchronous hello prevents the bind even after proof succeeds", async () => {
  const { w, calls } = poolWorld()
  const device = await newKey()
  const g = await rawGuest(w, versions)
  const release = Promise.withResolvers<void>()
  let checking = false
  w.runner.bootstrap.device = async () => {
    checking = true
    await release.promise
    return { publicKey: device.publicKey }
  }
  g.write(encodeMode("bootstrap"))
  const signature = b64u(await sign(device, bootstrapMessage(g.handshakeHash)))
  const data = encodeEnvelope({ op: "hello", id: 1, device: device.id, signature })
  g.write(encodeData(true, false, true, data.length, data))
  await w.clock.advance(100)
  assert.equal(checking, true)
  w.host.fencePins()
  release.resolve()
  await w.clock.advance(100)
  assert.deepEqual(calls, [])
  assert.deepEqual(g.frames.map((f) => f.type), ["close"])
  assert.deepEqual(g.ended, { code: 1001, reason: "off" })
})
