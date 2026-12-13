// SPDX-License-Identifier: GPL-3.0-or-later
// Design §8, "the heartbeat and the window": the window half, and the link tests (§2).
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { pair, wire, world, type World } from "./fixture.ts"
import { kbit, type Pair } from "./sim.ts"

const KiB = 1024
const MiB = 1024 * KiB
const CREDIT = 25 // a sealed credit frame

type Wired = Awaited<ReturnType<typeof wire>>

const connected = async (w: World) => {
  const { guest } = await w.guest()
  await pair(w, guest)
  const wired = await wire(w, guest)
  return { guest, ...wired, p: w.relay.pairs.at(-1)! }
}

/** Bytes of binary the page has received so far (after the first `{"ok":true}`). */
const binaryBytes = (received: unknown[]) =>
  received.reduce<number>((n, d) => n + (d instanceof ArrayBuffer ? d.byteLength : 0), 0)

const pending = <T>(promise: Promise<T>) => Promise.race([promise, Promise.resolve(null)])

/** The relay's and the endpoints' byte counters, for a failure message (review M5). */
const counters = (p: Pair) =>
  JSON.stringify({
    closed: p.stats.closed,
    toGuest: { forwarded: p.toGuest.forwarded, acked: p.toGuest.acked },
    toHost: { forwarded: p.toHost.forwarded, acked: p.toHost.acked },
    guestAcks: p.stats.guestAcks.slice(-20),
    hostWrites: p.stats.hostWrites.slice(-60),
    guestWrites: p.stats.guestWrites.slice(-60),
    flow: p.flow,
  })

/** Every relay close a cooperative pair could cause: receipts, the cap, rate, size. */
const assertNoRelayLimit = (p: Pair) => {
  if (p.stats.closed?.by === "relay") assert.fail(`the relay closed the pair: ${counters(p)}`)
}

/** A due receipt always goes before the credit for the same bytes: at every point of a socket's
 *  writes, it has written at least as many receipts as credits. */
const assertReceiptsLead = (writes: (string | number)[]) => {
  let acks = 0
  let credits = 0
  for (const x of writes) {
    if (typeof x === "string" && x.startsWith("ack ")) acks++
    else if (x === CREDIT) credits++
    assert.ok(acks >= credits, `credit #${credits} before its receipt`)
  }
}

const upload = (c: Wired["c"], bytes: number) => {
  for (let left = bytes; left > 0; left -= 256 * KiB) c.channel.send(new Uint8Array(Math.min(left, 256 * KiB)))
}

test("1 Mbit/s: a sustained transfer both ways at the minimum cap, no reconnects, windows hold", async () => {
  const w = world({ uplink: kbit(1000), downlink: kbit(1000), limits: { cap: 2.5 * MiB } })
  const { c, received, p } = await connected(w)
  c.channel.send(`download ${6 * MiB}`)
  upload(c, 3 * MiB)
  for (let t = 0; t < 300 && binaryBytes(received) < 6 * MiB; t++) await w.clock.advance(1000)
  await w.clock.advance(5000)
  assertNoRelayLimit(p)
  assert.equal(await pending(c.ended), null, "no reconnect")
  assert.equal(binaryBytes(received), 6 * MiB)
  assert.equal(received.filter((d) => typeof d === "string" && d.startsWith('{"got"')).length, 12)
  // The window, as the relay sees it: never more than 1 MiB of data plus a few control frames.
  assert.ok(p.flow.down.maxInTransit <= MiB + 4 * KiB, `down in transit ${p.flow.down.maxInTransit}`)
  assert.ok(p.flow.up.maxInTransit <= MiB + 4 * KiB, `up in transit ${p.flow.up.maxInTransit}`)
  // The page's own buffer stays under 256 KiB plus one message.
  assert.ok(p.flow.maxGuestPending <= 256 * KiB + 65535 + 1024, `guest buffered ${p.flow.maxGuestPending}`)
  assertReceiptsLead(p.stats.guestWrites)
  assertReceiptsLead(p.stats.hostWrites)
  // Credit only on boundaries: one per 256 KiB of data received, give or take the small messages.
  const guestCredits = p.stats.guestWrites.filter((x) => x === CREDIT).length
  assert.ok(Math.abs(guestCredits - Math.floor(p.flow.down.delivered / (256 * KiB))) <= 1, `credits ${guestCredits}`)
  // And none while idle.
  const before = p.stats.guestWrites.length
  const hostBefore = p.stats.hostWrites.filter((x) => x === CREDIT).length
  await w.clock.advance(3 * 60_000)
  assert.equal(p.stats.guestWrites.slice(before).filter((x) => x === CREDIT).length, 0)
  assert.equal(p.stats.hostWrites.filter((x) => x === CREDIT).length, hostBefore)
})

test("128 kbit/s: one direction full, no reconnects", async () => {
  const w = world({ uplink: kbit(128), downlink: kbit(128) })
  const { c, received, p } = await connected(w)
  c.channel.send(`download ${3 * MiB}`)
  for (let t = 0; t < 400 && binaryBytes(received) < 3 * MiB; t++) await w.clock.advance(1000)
  assertNoRelayLimit(p)
  assert.equal(await pending(c.ended), null, "no reconnect")
  assert.equal(binaryBytes(received), 3 * MiB)
})

test("128 kbit/s: both directions full, reconnects allowed, the relay never closes the pair", async () => {
  const w = world({ uplink: kbit(128), downlink: kbit(128) })
  const { c, received, p } = await connected(w)
  c.channel.send(`download ${2 * MiB}`)
  upload(c, 2 * MiB)
  for (let t = 0; t < 400 && binaryBytes(received) < 2 * MiB && !p.closed; t++) await w.clock.advance(1000)
  assertNoRelayLimit(p)
  const ending = await pending(c.ended)
  if (ending !== null) assert.equal(ending.code, 4008)
})

test("64 kbit/s: typing works; a sustained full-window transfer may reconnect, never a relay limit", async () => {
  const w = world({ uplink: kbit(64), downlink: kbit(64) })
  const { c, received, p } = await connected(w)
  const typed = received.length
  c.channel.send("k")
  await w.clock.advance(1500)
  assert.equal(received[typed], "k", "a keystroke round trip under 1.5 s")
  c.channel.send(`download ${2 * MiB}`)
  for (let t = 0; t < 400 && binaryBytes(received) < 2 * MiB && !p.closed; t++) await w.clock.advance(1000)
  assertNoRelayLimit(p)
  const ending = await pending(c.ended)
  if (ending !== null) assert.equal(ending.code, 4008)
})

test("asymmetric: a slow uplink with a full upload queue still answers the heartbeat", async () => {
  const w = world({ uplink: kbit(128), downlink: kbit(1000) })
  const { c, received, p } = await connected(w)
  upload(c, 2 * MiB)
  for (let t = 0; t < 300 && received.filter((d) => typeof d === "string" && d.startsWith('{"got"')).length < 8; t++) {
    await w.clock.advance(1000)
  }
  assertNoRelayLimit(p)
  assert.equal(await pending(c.ended), null)
  assert.ok(p.flow.maxGuestPending <= 256 * KiB + 65535 + 1024)
})

test("control frames come between the fragments of one big message, sealed at write time", async () => {
  const w = world({ uplink: kbit(1000), downlink: kbit(1000) })
  const { c, received, p } = await connected(w)
  const size = 5 * MiB
  c.channel.send(`one ${size}`)
  for (let t = 0; t < 200 && !received.some((d) => d instanceof ArrayBuffer); t++) await w.clock.advance(1000)
  assert.equal(await pending(c.ended), null, counters(p))
  const big = received.find((d) => d instanceof ArrayBuffer) as ArrayBuffer
  assert.equal(big.byteLength, size)
  const bytes = new Uint8Array(big)
  for (let i = 0; i < size; i += 4099) assert.equal(bytes[i], (i * 7) % 256)
  // A keepalive (17 or 49) and credit-free writes sit between full fragments in the host's log.
  const writes = p.stats.hostWrites
  const firstFull = writes.indexOf(65535)
  const lastFull = writes.lastIndexOf(65535)
  const between = writes.slice(firstFull, lastFull).filter((x) => x === 17 || x === 49)
  assert.ok(between.length >= 1, "a keepalive went out mid-message")
})

// Review §4: the §8 cases the suite was missing.

test("asymmetric the other way: slow downlink, fast uplink, both directions busy", async () => {
  const w = world({ uplink: kbit(10_000), downlink: kbit(256), limits: { cap: 2.5 * MiB } })
  const { c, received, p } = await connected(w)
  c.channel.send(`download ${2 * MiB}`)
  upload(c, 4 * MiB)
  const got = () => received.filter((d) => typeof d === "string" && d.startsWith('{"got"')).length
  for (let t = 0; t < 400 && (binaryBytes(received) < 2 * MiB || got() < 16); t++) await w.clock.advance(1000)
  assertNoRelayLimit(p)
  assert.equal(await pending(c.ended), null, "no reconnect")
  assert.equal(binaryBytes(received), 2 * MiB)
  assert.equal(got(), 16)
  assert.ok(p.flow.down.maxInTransit <= MiB + 4 * KiB, counters(p))
  assertReceiptsLead(p.stats.guestWrites)
  assertReceiptsLead(p.stats.hostWrites)
})

test("64 kbit/s both ways at once: the relay never closes the pair, and a reconnect is the only end", async () => {
  const w = world({ uplink: kbit(64), downlink: kbit(64) })
  const { c, received, p } = await connected(w)
  c.channel.send(`download ${512 * KiB}`)
  upload(c, 256 * KiB)
  for (let t = 0; t < 400 && binaryBytes(received) < 512 * KiB && !p.closed; t++) await w.clock.advance(1000)
  assertNoRelayLimit(p)
  const ending = await pending(c.ended)
  if (ending !== null) assert.equal(ending.code, 4008)
  else assert.equal(binaryBytes(received), 512 * KiB)
})

test("a drained local buffer with data still in transit: no deadline fires, the transfer completes", async () => {
  const w = world({ uplink: kbit(1000), downlink: kbit(1000) })
  const { c, received, p } = await connected(w)
  c.channel.send(`download ${3 * MiB}`)
  let seen = false
  for (let t = 0; t < 200 && binaryBytes(received) < 3 * MiB; t++) {
    await w.clock.advance(500)
    // The host's socket has nothing buffered (its hop is fast), while ~1 MiB is still on its way.
    if (p.host.bufferedAmount === 0 && p.flow.down.written - p.flow.down.delivered >= 512 * KiB) seen = true
  }
  assert.ok(seen, "a moment with the local buffer drained and data in transit")
  assertNoRelayLimit(p)
  assert.equal(await pending(c.ended), null)
  assert.equal(binaryBytes(received), 3 * MiB)
})

test("the guest seals at write time: its keepalive answers go out between queued upload fragments", async () => {
  const w = world({ uplink: kbit(256), downlink: kbit(1000) })
  const { c, received, p } = await connected(w)
  upload(c, 2 * MiB) // queued far longer than a beat
  const got = () => received.filter((d) => typeof d === "string" && d.startsWith('{"got"')).length
  for (let t = 0; t < 300 && got() < 8; t++) await w.clock.advance(1000)
  assertNoRelayLimit(p)
  assert.equal(await pending(c.ended), null, "the host read every frame in order")
  assert.equal(got(), 8)
  const writes = p.stats.guestWrites
  const firstFull = writes.indexOf(65535)
  const lastFull = writes.lastIndexOf(65535)
  const answers = writes.slice(firstFull, lastFull).filter((x) => x === 17 || x === 113)
  assert.ok(answers.length >= 1, "an answer went out mid-upload")
})
