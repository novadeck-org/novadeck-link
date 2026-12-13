// SPDX-License-Identifier: GPL-3.0-or-later
// Pacing against the relay's pair rate (contract 1 §1.5): one pacer for both roles. Short bursts
// go at full speed; sustained transfer never trips `4006 rate`.
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { Pacer } from "../src/pace.ts"
import { pair, wire, world, type World } from "./fixture.ts"

const KiB = 1024
const MiB = 1024 * KiB
const rate = 8 * MiB
const burst = 4 * MiB

/** The relay's own count (relay/src/slot.ts): whole seconds, the current one and the 9 before. */
class RelayWindow {
  second = 0
  ring = new Array<number>(10).fill(0)
  passes(nowMs: number, n: number): boolean {
    const second = Math.floor(nowMs / 1000)
    const gap = Math.min(10, second - this.second)
    for (let i = 1; i <= gap; i++) this.ring[(this.second + i) % 10] = 0
    this.second = second
    if (this.ring.reduce((a, b) => a + b, 0) + n > rate * 10 + burst) return false
    this.ring[second % 10]! += n
    return true
  }
}

test("the pacer never passes the relay's rule, whatever the phase of the relay's seconds", async () => {
  for (const phase of [0, 1, 250, 999, 517]) {
    // The pacer only reads the time: a plain counter stands in for the clock.
    let t = 0
    const clock = { now: () => t, advance: async (ms: number) => void (t += ms), setTimeout: () => 0 as never, clearTimeout: () => {} }
    const pacer = new Pacer({ rate, burst }, clock)
    const relay = new RelayWindow()
    const t0 = clock.now()
    let sent = 0
    let seed = phase + 1
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
    while (clock.now() - t0 < 120_000) {
      const n = 1 + Math.floor(random() * 65535)
      const wait = pacer.waitFor(n)
      if (wait > 0) {
        await clock.advance(wait)
        continue
      }
      // The relay sees it a little later than it was written, with jitter.
      assert.ok(relay.passes(clock.now() + phase + random() * 30, n), `relay refused at ${clock.now()} ms (phase ${phase})`)
      pacer.spend(n)
      sent += n
      if (random() < 0.3) await clock.advance(Math.floor(random() * 5))
    }
    const average = sent / 120
    assert.ok(average <= rate + burst / 10, `average ${(average / MiB).toFixed(2)} MiB/s`)
    assert.ok(average >= 0.85 * rate, `average ${(average / MiB).toFixed(2)} MiB/s`)
  }
})

const connected = async (w: World) => {
  const { guest } = await w.guest()
  await pair(w, guest)
  const wired = await wire(w, guest)
  return { ...wired, p: w.relay.pairs.at(-1)! }
}

const binary = (received: unknown[]) => received.reduce<number>((n, d) => n + (d instanceof ArrayBuffer ? d.byteLength : 0), 0)

test("a 20 MiB snapshot from cold lands in under a second on a fast link", async () => {
  const w = world()
  const { c, received, p } = await connected(w)
  const start = w.clock.now()
  c.channel.send(`one ${20 * MiB}`)
  while (binary(received) < 20 * MiB && w.clock.now() - start < 30_000) await w.clock.advance(50)
  const took = w.clock.now() - start
  assert.equal(binary(received), 20 * MiB)
  assert.equal(p.stats.closed, null)
  assert.ok(took < 1000, `took ${took} ms`)
})

test("a sustained download past 10 s (5 × 24 MiB back to back) never trips the relay's rate", async () => {
  const w = world()
  const { c, received, p } = await connected(w)
  const start = w.clock.now()
  for (let file = 1; file <= 5; file++) {
    c.channel.send(`download ${24 * MiB}`)
    while (binary(received) < file * 24 * MiB && p.stats.closed === null && w.clock.now() - start < 120_000) await w.clock.advance(100)
  }
  const took = (w.clock.now() - start) / 1000
  assert.equal(p.stats.closed, null, `closed: ${JSON.stringify(p.stats.closed)}`)
  assert.equal(binary(received), 120 * MiB)
  assert.ok(took > 10, `took ${took} s`)
  // The relay itself lets 84 MiB through in the first 10 s; what matters is that it never closed.
})

test("a sustained upload past 10 s (5 × 24 MiB in 192 KiB messages, as P1 sends) never trips it", async () => {
  const w = world()
  const { c, received, p } = await connected(w)
  const got = () => received.filter((d) => typeof d === "string" && d.startsWith('{"got"')).length
  const start = w.clock.now()
  const perFile = 128 // × 192 KiB = 24 MiB
  for (let i = 0; i < 5 * perFile; i++) c.channel.send(new Uint8Array(192 * KiB))
  while (got() < 5 * perFile && p.stats.closed === null && w.clock.now() - start < 120_000) await w.clock.advance(100)
  const took = (w.clock.now() - start) / 1000
  assert.equal(p.stats.closed, null, `closed: ${JSON.stringify(p.stats.closed)}`)
  assert.equal(got(), 5 * perFile)
  assert.ok(took > 10, `took ${took} s`)
})
