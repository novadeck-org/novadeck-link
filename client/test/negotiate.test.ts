// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 §2.1–2.2: negotiation, the prologue, and the known-answer vectors, checked here and
// by an independent Noise implementation (test/interop/noise_vectors.py).
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

import { fromHex, hex } from "../src/bytes.ts"
import { decodeOffer, decodeSelection, encodeOffer, prologue, select, acceptSelection, serializeOrigin } from "../src/negotiate.ts"
import { createHost, generateHostKey } from "../src/host/index.ts"
import { Initiator, keyPairFrom, NoiseError, Responder } from "../src/noise.ts"
import { drive, pair, slot, world, type World } from "./fixture.ts"

const hostOptionsFor = (w: World) => ({ hostKey: generateHostKey(), slot, origin: "", dataUrl: "wss://x/r1/data", maxSend: 1, wire: w.runner.wire, bootstrap: w.runner.bootstrap })

const vectorsPath = fileURLToPath(new URL("./vectors/channel-v1.json", import.meta.url))
const poolVectors = fileURLToPath(new URL("./vectors/channel-v2.json", import.meta.url))
const v = JSON.parse(readFileSync(vectorsPath, "utf8"))

test("our composition reproduces the vectors", () => {
  const host = keyPairFrom(fromHex(v.hostStaticSecret))
  assert.equal(hex(host.publicKey), v.hostStaticPublic)
  for (const c of v.cases) {
    const p = prologue(fromHex(c.offer), fromHex(c.selection), v.slot, v.origin)
    assert.equal(hex(p), c.prologue)
    const i = new Initiator(p, host.publicKey, keyPairFrom(fromHex(v.guestEphemeralSecret)))
    const r = new Responder(p, host, keyPairFrom(fromHex(v.hostEphemeralSecret)))
    const m1 = i.writeMessage1()
    assert.equal(hex(m1), c.message1)
    r.readMessage1(m1)
    const w2 = r.writeMessage2()
    assert.equal(hex(w2.message), c.message2)
    const { transport } = i.readMessage2(w2.message)
    assert.equal(hex(transport.handshakeHash), c.handshakeHash)
    for (const f of c.guestToHost) assert.equal(hex(transport.send.seal(fromHex(f.plaintext))), f.ciphertext)
    for (const f of c.hostToGuest) assert.equal(hex(w2.transport.send.seal(fromHex(f.plaintext))), f.ciphertext)
  }
})

test("offers that differ while the selection agrees fail the handshake", () => {
  const t = v.tampered
  const host = keyPairFrom(fromHex(v.hostStaticSecret))
  const i = new Initiator(fromHex(t.guestPrologue), host.publicKey)
  const r = new Responder(fromHex(t.hostPrologue), host)
  assert.throws(() => r.readMessage1(i.writeMessage1()), NoiseError)
})

test("an independent Noise implementation agrees (python noiseprotocol)", (t) => {
  const python = process.env["NOISE_PYTHON"] ?? "python3"
  const probe = spawnSync(python, ["-I", "-c", "import noise"], { encoding: "utf8" })
  if (probe.status !== 0) {
    t.skip(`no python with noiseprotocol (set NOISE_PYTHON); ${probe.stderr?.trim().split("\n").at(-1) ?? ""}`)
    return
  }
  const script = fileURLToPath(new URL("./interop/noise_vectors.py", import.meta.url))
  assert.equal(execFileSync(python, ["-I", script, vectorsPath], { encoding: "utf8" }).trim(), "ok")
  assert.equal(execFileSync(python, ["-I", script, poolVectors], { encoding: "utf8" }).trim(), "ok")
})

test("the two channel 2 transcripts, proofs and pin frames reproduce byte for byte", () => {
  const script = fileURLToPath(new URL("../scripts/pin-vectors.ts", import.meta.url))
  assert.equal(execFileSync(process.execPath, [script], { encoding: "utf8" }), readFileSync(poolVectors, "utf8"))
})

test("selection: the highest common version at or above the host's oldest safe one", () => {
  assert.deepEqual(select([1, 2, 3], [1, 2], 1), { version: 2 })
  assert.deepEqual(select([1], [1, 2], 2), { refuse: "update-page" })
  assert.deepEqual(select([5, 6], [1, 2], 1), { refuse: "update-host" })
  assert.equal(acceptSelection(3, [1, 2], 1), false, "not in the offer")
  assert.equal(acceptSelection(1, [1, 2], 2), false, "below the guest's oldest safe")
  assert.equal(decodeOffer(encodeOffer(Array.from({ length: 31 }, (_, i) => i + 1)))?.length, 31)
  assert.equal(decodeOffer(new Uint8Array([1, 0])), null)
  assert.equal(decodeSelection(new Uint8Array([2, 0])), null)
  assert.throws(() => encodeOffer(Array.from({ length: 32 }, (_, i) => i)))
})

test("no overlap: the host closes 4005 before Noise and says which side needs the update", async () => {
  const w = world()
  const old = await w.guest({ versions: [0], oldestSafe: 0 })
  const tooOld = await drive(w.clock, old.guest.connect().catch((e: unknown) => e))
  assert.equal((tooOld as { kind: string }).kind, "unpaired") // nothing to connect with yet
  const signIn = await drive(w.clock, old.guest.signIn({ code: "x", name: "n" }).catch((e: unknown) => e))
  assert.equal((signIn as { ending?: { advice: string } }).ending?.advice, "update-page")
  const ahead = await w.guest({ versions: [9], oldestSafe: 9 })
  const r = await drive(w.clock, ahead.guest.signIn({ code: "x", name: "n" }).catch((e: unknown) => e))
  assert.equal((r as { ending?: { advice: string } }).ending?.advice, "update-host")
  assert.equal(old.guest.pinned, false, "no pin from a failed negotiation")
  void pair
})

test("no overlap closes 4005 before any code is spent: the same code signs in once the versions meet", async () => {
  const w = world()
  w.runner.codes.add("c1")
  const old = await w.guest({ versions: [0], oldestSafe: 0 })
  const tooOld = await drive(w.clock, old.guest.signIn({ code: "c1", name: "n" }).catch((e: unknown) => e))
  assert.equal((tooOld as { ending?: { advice: string } }).ending?.advice, "update-page")
  const ahead = await w.guest({ versions: [9], oldestSafe: 9 })
  const tooNew = await drive(w.clock, ahead.guest.signIn({ code: "c1", name: "n" }).catch((e: unknown) => e))
  assert.equal((tooNew as { ending?: { advice: string } }).ending?.advice, "update-host")
  assert.deepEqual(w.runner.spent, [], "neither refusal reached the runner's sign-in")
  assert.ok(w.runner.codes.has("c1"))
  // The page updated (same storage, current versions): the code still works, once.
  const updated = await w.guest({ storage: old.storage })
  const result = await drive(w.clock, updated.guest.signIn({ code: "c1", name: "n" }))
  assert.equal(result.ok, true)
  assert.deepEqual(w.runner.spent, ["c1"])
})

test("the host refuses a relay whose ready names a cap under 2.5 MiB: 4005 relay-limits", async () => {
  const w = world({ limits: { cap: 2 * 1024 * 1024 } })
  const { guest } = await w.guest()
  w.runner.codes.add("c")
  const r = await drive(w.clock, guest.signIn({ code: "c", name: "n" }).catch((e: unknown) => e))
  const ending = (r as { ending?: { code: number; reason: string; advice: string } }).ending
  assert.equal(ending?.code, 4005)
  assert.equal(ending?.advice, "not-this-relay")
  assert.ok(w.events.some((e) => e.type === "relay-limits" && e.cap === 2 * 1024 * 1024))
  assert.equal(guest.pinned, false)
})

test("the origin in the prologue is its RFC 6454 serialization (vectors), on both ends", async () => {
  for (const { input, serialized } of v.origins.cases as { input: string; serialized: string | null }[]) {
    assert.equal(serializeOrigin(input), serialized, input)
  }
  // A host whose setting was saved untidily still meets a page at the clean origin.
  const w = world({ hostOrigin: `HTTPS://${slot.toUpperCase()}.novadeck.link:443/` })
  const { guest } = await w.guest()
  await pair(w, guest)
  assert.throws(() => createHost({ ...hostOptionsFor(w), origin: `https://${slot}.novadeck.link/app` }), TypeError)
})

test("channel 2 binds offer, selection, origin, slot and the exact selected host key", () => {
  const pool = JSON.parse(readFileSync(poolVectors, "utf8"))
  const c = pool.cases[0]
  const offer = fromHex(c.offer)
  const selection = fromHex(c.selection)
  const host = keyPairFrom(fromHex(c.hostStaticSecret))
  for (const altered of [
    prologue(encodeOffer([2]), selection, slot, pool.origin),
    prologue(offer, fromHex("020001"), slot, pool.origin),
    prologue(offer, selection, slot, "https://other.example"),
    prologue(offer, selection, "a".repeat(26), pool.origin),
  ]) {
    assert.throws(() => new Responder(altered, host).readMessage1(fromHex(c.message1)), NoiseError)
  }
  const b = keyPairFrom(fromHex(pool.cases[1].hostStaticSecret))
  assert.throws(() => new Responder(fromHex(c.prologue), b).readMessage1(fromHex(c.message1)), NoiseError)
  const i = new Initiator(fromHex(c.prologue), host.publicKey, keyPairFrom(fromHex(c.guestEphemeralSecret)))
  i.writeMessage1()
  const { transport } = i.readMessage2(fromHex(c.message2))
  const frame = c.hostToGuest[0]
  assert.equal(hex(transport.receive.open(fromHex(frame.ciphertext))), frame.plaintext)
  assert.throws(() => transport.receive.open(fromHex(frame.ciphertext)), NoiseError)
})
