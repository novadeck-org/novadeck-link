// SPDX-License-Identifier: GPL-3.0-or-later
// Design §8, "the heartbeat and the window": the heartbeat half.
import assert from "node:assert/strict"
import { test } from "node:test"

import type { Bytes } from "../src/bytes.ts"
import { encodeMode, type Frame } from "../src/frames.ts"
import { memoryStorage } from "../src/guest/index.ts"
import { drive, pair, wire, world } from "./fixture.ts"
import { newKey, provenRawGuest, rawGuest, type RawGuest } from "./raw.ts"
import { ClockView } from "./sim.ts"

// Sealed sizes of control frames (plaintext + 16-byte tag).
const NONCE_KEEPALIVE = 49
const NONCE_ANSWER = 113

/** When each write of `size` bytes happened, from a socket's log of writes (by index). */
const writesOf = (writes: (string | number)[], size: number) => writes.filter((x) => x === size).length

test("a connection started just before a slot tick stays up, with a nonce every fifth tick", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  // The slot's beat started with the first dial; line the wire connection up just before a tick.
  const sinceStart = (w.clock.now() - 1_700_000_000_000) % 20_000
  await w.clock.advance(20_000 - sinceStart - 400)
  const { c } = await wire(w, guest)
  const p = w.relay.pairs.at(-1)!
  await w.clock.advance(10 * 60_000)
  assert.equal((await Promise.race([c.ended, Promise.resolve(null)])), null, "still connected after 10 idle minutes")
  // About 600 s / 100 s = 6 nonces, each answered once.
  const nonces = writesOf(p.stats.hostWrites, NONCE_KEEPALIVE)
  const answers = writesOf(p.stats.guestWrites, NONCE_ANSWER)
  assert.ok(nonces >= 5 && nonces <= 7, `nonces: ${nonces}`)
  assert.equal(answers, nonces)
  // No credit traffic while idle: nothing near a 256 KiB boundary was ever crossed.
  assert.equal(writesOf(p.stats.guestWrites, 25), 0)
  assert.equal(writesOf(p.stats.hostWrites, 25), 0)
})

test("a vanished pair is closed by both ends' deadlines (host ≤ 60 s quiet, guest ≤ 50 s)", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const { c } = await wire(w, guest)
  const start = w.clock.now()
  w.relay.pairs.at(-1)!.vanish()
  const ending = await drive(w.clock, c.ended, 120_000)
  assert.equal(ending.code, 4008)
  assert.equal(ending.reason, "heartbeat")
  assert.equal(ending.advice, "reconnect")
  assert.ok(w.clock.now() - start <= 61_000, `guest closed after ${w.clock.now() - start} ms`)
  await w.clock.advance(80_000)
  const closed = w.events.filter((e) => e.type === "closed" && e.reason === "heartbeat")
  assert.ok(closed.length >= 1, "the host closed its side on silence")
  assert.equal(w.host.count.wire, 0)
})

test("a frozen page (over a minute) comes back to a closed connection and reconnects without pairing", async () => {
  const w = world()
  const view = new ClockView(w.clock)
  const { guest } = await w.guest({ view })
  await pair(w, guest)
  const { c } = await wire(w, guest)
  view.freeze()
  await w.clock.advance(90_000)
  view.thaw()
  const ending = await drive(w.clock, c.ended, 20_000)
  assert.equal(ending.code, 4008)
  assert.equal(ending.advice, "reconnect")
  const again = await wire(w, guest)
  assert.deepEqual(JSON.parse(again.received[0] as string), { ok: true }, "a fresh wire proof, no new pairing")
})

test("a page woken more than 10 s late waits 10 s for queued frames before giving up", async () => {
  const w = world()
  const view = new ClockView(w.clock)
  const { guest } = await w.guest({ view })
  await pair(w, guest)
  const { c } = await wire(w, guest)
  const p = w.relay.pairs.at(-1)!
  // Just after a plain keepalive reaches the page (its last heard), it writes something the host
  // doesn't answer 18 s later (the host's last heard), then freezes for 52 s: its 50 s timer
  // fires 20 s late, while the host is still within its 60 s.
  const plain = () => writesOf(p.stats.hostWrites, 17)
  const before = plain()
  for (let i = 0; i < 300 && plain() === before; i++) await w.clock.advance(100)
  await w.clock.advance(18_000)
  c.channel.send("quiet")
  await w.clock.advance(50)
  view.freeze()
  await w.clock.advance(52_000)
  view.thaw(2_000)
  await w.clock.advance(60_000)
  assert.equal(await Promise.race([c.ended, Promise.resolve(null)]), null, "not closed by its own late timer")
})

test("a nonce answered two ticks after it was sent is kept", async () => {
  const w = world()
  const view = new ClockView(w.clock)
  const { guest } = await w.guest({ view })
  await pair(w, guest)
  const { c } = await wire(w, guest)
  const p = w.relay.pairs.at(-1)!
  // Wait for the first nonce to be written, then freeze the page so its answer comes ~40 s late.
  for (let i = 0; i < 200 && writesOf(p.stats.hostWrites, NONCE_KEEPALIVE) === 0; i++) await w.clock.advance(500)
  assert.equal(writesOf(p.stats.hostWrites, NONCE_KEEPALIVE), 1)
  view.freeze()
  await w.clock.advance(40_000)
  view.thaw()
  await w.clock.advance(5_000)
  assert.equal(writesOf(p.stats.guestWrites, NONCE_ANSWER), 1)
  await w.clock.advance(200_000)
  assert.equal(await Promise.race([c.ended, Promise.resolve(null)]), null)
  assert.ok(writesOf(p.stats.hostWrites, NONCE_KEEPALIVE) >= 2, "the next nonce came after the answer")
})

test("two healthy tabs sharing a key, across ticks; four tabs plus a fifth refused with device-limit", async () => {
  const w = world()
  const storage = memoryStorage()
  const tabs = await Promise.all([1, 2, 3, 4, 5].map(() => w.guest({ storage })))
  await pair(w, tabs[0]!.guest)
  const a = await wire(w, tabs[0]!.guest)
  const b = await wire(w, tabs[1]!.guest)
  await w.clock.advance(5 * 60_000)
  for (const t of [a, b]) assert.equal(await Promise.race([t.c.ended, Promise.resolve(null)]), null)
  await wire(w, tabs[2]!.guest)
  await wire(w, tabs[3]!.guest)
  assert.equal(w.host.count.wire, 4)
  const fifth = await wire(w, tabs[4]!.guest)
  const ending = await drive(w.clock, fifth.c.ended, 5_000)
  assert.equal(ending.code, 4001)
  assert.equal(ending.advice, "too-many-tabs")
  assert.equal(w.host.count.wire, 4, "never displacing a live one")
})

test("a flapping device is never refused: each reconnect names the connection it replaces", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  let current = await wire(w, guest)
  for (let i = 0; i < 6; i++) {
    w.relay.pairs.at(-1)!.vanish()
    // The page learns of the loss by its own deadline; the host may not have yet.
    await drive(w.clock, current.c.ended, 70_000)
    current = await wire(w, guest)
    assert.deepEqual(JSON.parse(current.received[0] as string), { ok: true }, `reconnect ${i + 1}`)
    assert.ok(w.host.count.wire <= 4)
  }
  assert.equal(w.events.filter((e) => e.type === "closed" && e.reason === "device-limit").length, 0)
})

// ── Nonce timing, against a hand-driven guest that times its own answers ─────────────────────

const isNonce = (f: Frame): f is Extract<Frame, { type: "keepalive" }> & { nonce: Bytes } => f.type === "keepalive" && f.nonce !== null
const isPlain = (f: Frame) => f.type === "keepalive" && f.nonce === null
/** When each frame matching `test` reached the guest. */
const timesOf = (g: RawGuest, test: (f: Frame) => boolean, after = 0) => g.frames.flatMap((f, i) => (test(f) && g.times[i]! > after ? [g.times[i]!] : []))
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n)) as Bytes

test("the first nonce is on the fifth tick after the wire proof, then one every fifth tick while answered", async () => {
  const w = world()
  const a = await provenRawGuest(w)
  a.onFrame((f) => isNonce(f) && void a.answerNonce(f.nonce))
  // A second connection that negotiates just before a tick of the slot's beat and proves 18 s
  // later: the tick it waited through doesn't count toward its first nonce.
  const seen = timesOf(a, isPlain).length
  for (let i = 0; i < 300 && timesOf(a, isPlain).length === seen; i++) await w.clock.advance(100)
  await w.clock.advance(19_500)
  const g = await provenRawGuest(w, { holdMs: 9_000 })
  g.onFrame((f) => isNonce(f) && void g.answerNonce(f.nonce))
  await w.clock.advance(620_000)
  assert.equal(g.ended, null)
  const nonces = timesOf(g, isNonce)
  assert.ok(nonces.length >= 5, `nonces: ${nonces.length}`)
  const first = nonces[0]! - g.provenAt
  assert.ok(first > 80_000 && first <= 100_500, `first nonce ${first} ms after the proof`)
  for (let i = 1; i < nonces.length; i++) {
    const gap = nonces[i]! - nonces[i - 1]!
    assert.ok(gap >= 99_500 && gap <= 100_500, `nonce ${i + 1} came ${gap} ms after the one before`)
  }
})

test("one nonce at a time: a fifth tick sends a plain keepalive, a stale answer is ignored, an answer at 115 s is kept, the next nonce follows it", async () => {
  const w = world()
  const g = await provenRawGuest(w)
  let first: { nonce: Bytes; at: number } | null = null
  g.onFrame((f) => {
    if (isNonce(f) && first === null) first = { nonce: f.nonce, at: w.clock.now() }
  })
  for (let i = 0; i < 300 && first === null; i++) await w.clock.advance(500)
  const n1 = first as { nonce: Bytes; at: number } | null
  assert.ok(n1, "a first nonce")
  await w.clock.advance(60_000)
  await g.answerNonce(random(32)) // a nonce the host never sent: ignored, not a close
  await w.clock.advance(n1.at + 115_000 - w.clock.now())
  assert.equal(g.ended, null)
  assert.equal(timesOf(g, isNonce, n1.at).length, 0, "no second nonce while the first is outstanding")
  assert.ok(timesOf(g, isPlain, n1.at).length >= 5, "plain keepalives kept coming, the fifth tick's included")
  await g.answerNonce(n1.nonce)
  const answeredAt = w.clock.now()
  await w.clock.advance(120_000)
  assert.equal(g.ended, null, "the late answer was kept")
  const next = timesOf(g, isNonce, n1.at)[0]
  assert.ok(next !== undefined, "a next nonce")
  const after = next - answeredAt
  assert.ok(after >= 80_000 && after <= 100_500, `next nonce ${after} ms after the answer`)
})

test("the heartbeat starts only at authentication: nothing during negotiation or before the proof, while the slot beats for others", async () => {
  const w = world()
  const a = await provenRawGuest(w)
  // Start the second connection just before a tick of the slot's beat.
  const ticks = () => timesOf(a, (f) => f.type === "keepalive").length
  const seen = ticks()
  for (let i = 0; i < 300 && ticks() === seen; i++) await w.clock.advance(100)
  await w.clock.advance(19_500)
  const b = await rawGuest(w)
  const start = w.clock.now()
  await w.clock.advance(9_000) // negotiated, no mode yet
  b.write(encodeMode("wire"))
  await w.clock.advance(9_000) // a mode, no proof yet
  assert.ok(timesOf(a, (f) => f.type === "keepalive", start).length >= 1, "the slot beat meanwhile")
  assert.equal(b.frames.length, 0, "nothing reached the unauthenticated connection")
})

test("a bootstrap session held open beats like a wire connection: nonces answered, it stays up", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const session = await drive(w.clock, guest.bootstrap())
  const p = w.relay.pairs.at(-1)!
  await w.clock.advance(5 * 60_000)
  assert.equal(await Promise.race([session.ended, Promise.resolve(null)]), null)
  const nonces = writesOf(p.stats.hostWrites, NONCE_KEEPALIVE)
  assert.ok(nonces >= 2 && nonces <= 3, `nonces: ${nonces}`)
  assert.equal(writesOf(p.stats.guestWrites, NONCE_ANSWER), nonces)
  session.close()
})

// ── The per-device limit ──────────────────────────────────────────────────────────────────────

test("bootstrap connections don't count toward a device's four: with four tabs wired, a fifth still fetches the build", async () => {
  const w = world()
  const storage = memoryStorage()
  const tabs = await Promise.all([1, 2, 3, 4, 5].map(() => w.guest({ storage })))
  await pair(w, tabs[0]!.guest)
  for (const t of tabs.slice(0, 4)) await wire(w, t.guest)
  assert.equal(w.host.count.wire, 4)
  const build = await drive(w.clock, tabs[4]!.guest.fetchBuild())
  assert.ok(build.files.size > 0)
  assert.equal(w.host.count.wire, 4)
  assert.equal(w.events.filter((e) => e.type === "closed" && e.reason === "device-limit").length, 0)
})

test("replaces closes only the named connection of the same device; an unknown name closes nothing", async () => {
  const w = world()
  const key = await newKey()
  const tabs: RawGuest[] = []
  for (let i = 0; i < 4; i++) tabs.push(await provenRawGuest(w, { key }))
  assert.equal(w.host.count.wire, 4)
  // A name the host doesn't know: nothing closes, and a fifth is still refused.
  const unknown = await provenRawGuest(w, { key, replaces: random(32) })
  assert.deepEqual(await drive(w.clock, unknown.closed, 5_000), { code: 4001, reason: "device-limit" })
  // Another device naming one of these: it signs in on its own count, and closes nothing.
  const other = await provenRawGuest(w, { replaces: tabs[1]!.handshakeHash })
  await w.clock.advance(1_000)
  assert.equal(other.ended, null)
  assert.deepEqual(tabs.map((t) => t.ended), [null, null, null, null])
  // The same device naming tab 3: that one closes first, and the newcomer takes its seat.
  const next = await provenRawGuest(w, { key, replaces: tabs[2]!.handshakeHash })
  await w.clock.advance(1_000)
  assert.deepEqual(tabs[2]!.ended, { code: 4008, reason: "replaced" })
  assert.equal(next.ended, null)
  assert.deepEqual([tabs[0]!.ended, tabs[1]!.ended, tabs[3]!.ended], [null, null, null])
  assert.equal(w.host.count.wire, 5, "four for this device, one for the other")
})
