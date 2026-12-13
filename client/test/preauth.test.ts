// SPDX-License-Identifier: GPL-3.0-or-later
// What a guest that hasn't authenticated can make the host do (security review 12-09, finding 1):
// anyone with the host key gets this far, so each connection gets one attempt, a few places, and
// short deadlines.
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { encodeEnvelope, decodeEnvelope } from "../src/bootstrap.ts"
import { b64u } from "../src/bytes.ts"
import { encodeData, encodeMode } from "../src/frames.ts"
import { createHost, generateHostKey, type HostOptions } from "../src/host/index.ts"
import { bootstrapMessage, signInMessage } from "../src/proofs.ts"
import type { WebSocketLike } from "../src/relay.ts"
import { drive, origin, slot, world, type World } from "./fixture.ts"
import { newKey, provenRawGuest, rawGuest, sign } from "./raw.ts"
import { VirtualClock } from "./sim.ts"

/** A raw guest in bootstrap mode: `request` sends an envelope, `answers` collects the headers back. */
const bootstrapGuest = async (w: World) => {
  const g = await rawGuest(w)
  g.write(encodeMode("bootstrap"))
  const answers: Record<string, unknown>[] = []
  g.onFrame((f) => {
    if (f.type !== "data" || !f.first || f.more) return
    const envelope = decodeEnvelope(f.chunk.slice().buffer)
    if (envelope) answers.push(envelope.header)
  })
  const request = (header: Record<string, unknown>) => {
    const bytes = encodeEnvelope(header)
    g.write(encodeData(true, false, true, bytes.length, bytes))
  }
  return Object.assign(g, { answers, request })
}

/** Counts the runner's sign-in calls. */
const countSignIns = (w: World): { calls: number } => {
  const counted = { calls: 0 }
  const signIn = w.runner.bootstrap.signIn
  w.runner.bootstrap.signIn = (request) => {
    counted.calls++
    return signIn(request)
  }
  return counted
}

test("a refused sign-in is answered, then its connection closes: later attempts on it are never read", async () => {
  const w = world()
  const counted = countSignIns(w)
  const key = await newKey()
  const g = await bootstrapGuest(w)
  const signature = b64u(await sign(key, signInMessage(g.handshakeHash)))
  for (let id = 0; id < 3; id++) {
    g.request({ id, op: "sign-in", code: `WRONG-${id}`, name: "flood", publicKey: b64u(key.publicKey), signature })
    await w.clock.advance(100)
  }
  const closed = await drive(w.clock, g.closed, 3_000)
  assert.deepEqual(g.answers, [{ id: 0, refused: "code" }])
  assert.equal(counted.calls, 1, "the runner saw one attempt")
  assert.deepEqual(closed, { code: 1000, reason: "refused" })
})

test("a sign-in with a bad signature costs one verify: refused bad-proof, then closed", async () => {
  const w = world()
  const counted = countSignIns(w)
  const key = await newKey()
  const g = await bootstrapGuest(w)
  for (let id = 0; id < 3; id++) {
    g.request({ id, op: "sign-in", code: "K7QM-2D9X-PR4T-HV8N", name: "flood", publicKey: b64u(key.publicKey), signature: b64u(new Uint8Array(64)) })
    await w.clock.advance(100)
  }
  const closed = await drive(w.clock, g.closed, 3_000)
  assert.deepEqual(g.answers, [{ id: 0, refused: "bad-proof" }])
  assert.equal(counted.calls, 0)
  assert.deepEqual(closed, { code: 1000, reason: "refused" })
})

test("a hello for a device the computer doesn't know is answered, then the connection closes", async () => {
  const w = world()
  const key = await newKey()
  const g = await bootstrapGuest(w)
  g.request({ id: 1, op: "hello", device: key.id, signature: b64u(await sign(key, bootstrapMessage(g.handshakeHash))) })
  await w.clock.advance(100)
  g.request({ id: 2, op: "hello", device: key.id, signature: b64u(await sign(key, bootstrapMessage(g.handshakeHash))) })
  const closed = await drive(w.clock, g.closed, 3_000)
  assert.deepEqual(g.answers, [{ id: 1, refused: "unknown" }])
  assert.deepEqual(closed, { code: 1000, reason: "refused" })
})

test("a call before binding is refused `unbound`, then the connection closes", async () => {
  const w = world()
  const g = await bootstrapGuest(w)
  g.request({ id: 1, op: "page.file", path: "index.html" })
  const closed = await drive(w.clock, g.closed, 3_000)
  assert.deepEqual(g.answers, [{ id: 1, refused: "unbound" }])
  assert.deepEqual(closed, { code: 1000, reason: "refused" })
})

test("a bound connection's refusals leave it open", async () => {
  const w = world()
  const key = await newKey()
  w.runner.devices.set(key.id, { publicKey: key.publicKey, name: "phone" })
  const g = await bootstrapGuest(w)
  g.request({ id: 1, op: "hello", device: key.id, signature: b64u(await sign(key, bootstrapMessage(g.handshakeHash))) })
  await w.clock.advance(200)
  g.request({ id: 2, op: "page.file", path: "no-such-file" })
  g.request({ id: 3, op: "nonsense" })
  await w.clock.advance(3_000)
  assert.deepEqual(g.answers, [
    { id: 1, ok: true },
    { id: 2, refused: "not-found" },
    { id: 3, refused: "unknown-op" },
  ])
  assert.equal(g.ended, null)
})

test("past 8 connections that haven't authenticated, a new one closes the oldest; an authenticated one is never closed for it", async () => {
  const w = world()
  const proven = await provenRawGuest(w)
  const stalled = []
  for (let i = 0; i < 9; i++) {
    const g = await rawGuest(w)
    g.write(encodeMode("wire"))
    stalled.push(g)
  }
  await w.clock.advance(200)
  assert.deepEqual(stalled[0]!.ended, { code: 4008, reason: "evicted" })
  assert.deepEqual(
    stalled.slice(1).map((g) => g.ended),
    Array(8).fill(null),
  )
  assert.equal(proven.ended, null)
  assert.equal(w.host.count.wire, 9, "the proven one and the 8 newest stalled")
  // And a real phone still signs in past them.
  const { guest } = await w.guest()
  w.runner.codes.add("K7QM-2D9X-PR4T-HV8N")
  const result = await drive(w.clock, guest.signIn({ code: "K7QM-2D9X-PR4T-HV8N", name: "phone" }), 10_000)
  assert.equal(result.ok, true)
})

test("no mode within 5 s of ready, or no proof within 5 s of the mode: closed 4008 timeout", async () => {
  const w = world()
  const silent = await rawGuest(w)
  const readyAt = w.clock.now()
  const withMode = await rawGuest(w)
  withMode.write(encodeMode("bootstrap"))
  const modeAt = w.clock.now()
  const [a, b] = await drive(w.clock, Promise.all([silent.closed, withMode.closed]), 20_000)
  assert.deepEqual(a, { code: 4008, reason: "timeout" })
  assert.deepEqual(b, { code: 4008, reason: "timeout" })
  assert.ok(w.clock.now() - readyAt <= 5_500 + (modeAt - readyAt), `closed ${w.clock.now() - readyAt} ms after ready`)
})

test("a data dial the relay never answers with `ready` is given up after 10 s", async () => {
  const clock = new VirtualClock()
  const closes: { code: number | undefined; reason: string | undefined }[] = []
  // A socket that never opens, as a relay that takes the dial and says nothing.
  const socket: WebSocketLike = {
    readyState: 0,
    binaryType: "arraybuffer",
    bufferedAmount: 0,
    send: () => {},
    close: (code, reason) => void closes.push({ code, reason }),
    addEventListener: () => {},
  }
  const host = createHost({
    hostKey: generateHostKey(),
    slot,
    origin,
    dataUrl: `wss://${slot}.novadeck.link/v1/data`,
    maxSend: 1024 * 1024,
    dial: () => socket,
    wire: () => {},
    bootstrap: {} as HostOptions["bootstrap"],
    clock,
  })
  assert.equal(host.open("token"), "dialing")
  await clock.advance(9_900)
  assert.equal(host.count.pending, 1)
  await clock.advance(200)
  assert.equal(host.count.pending, 0)
  assert.deepEqual(closes, [{ code: 4008, reason: "timeout" }])
})

test("eviction passes over a connection whose sign-in the runner is handling: its answer isn't lost", async () => {
  const w = world()
  const signIn = w.runner.bootstrap.signIn
  // A runner slow to answer: 1.5 s, while 8 newer connections arrive.
  w.runner.bootstrap.signIn = (request) =>
    new Promise((resolve) => {
      w.clock.setTimeout(() => resolve(signIn(request)), 1_500)
    })
  const { guest } = await w.guest()
  w.runner.codes.add("K7QM-2D9X-PR4T-HV8N")
  const result = guest.signIn({ code: "K7QM-2D9X-PR4T-HV8N", name: "phone" })
  // Until the phone's sign-in has reached the runner.
  for (let i = 0; i < 100 && w.host.count.bootstrap === 0; i++) await w.clock.advance(50)
  await w.clock.advance(300)
  const stalled = []
  for (let i = 0; i < 8; i++) {
    const g = await rawGuest(w)
    g.write(encodeMode("wire"))
    stalled.push(g)
  }
  assert.equal((await drive(w.clock, result, 10_000)).ok, true)
  assert.ok(stalled.some((g) => g.ended?.reason === "evicted"), "a stalled one went instead")
})
