// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fromHex, hex } from "../src/bytes.ts"
import { mergePins, type SlotPins } from "../src/guest/pin-store.ts"
import { decodePins, hostId } from "../src/pins.ts"
import { verifyP256, wireMessage } from "../src/proofs.ts"
import { slot } from "./fixture.ts"

const vectors = JSON.parse(readFileSync(new URL("./vectors/channel-v2.json", import.meta.url), "utf8"))
const machine = (index: number) => {
  const row = vectors.hosts[index]
  const hostKey = fromHex(row.hostKey)
  assert.equal(hostId(hostKey), row.knock)
  return { hostKey, runnerId: row.runnerId as string }
}
const a = machine(0), b = machine(1), c = machine(2)
const initial: SlotPins = {
  slot, generation: "test", dropped: new Set(),
  live: new Map([[hostId(a.hostKey), { hostKey: a.hostKey, runnerId: null, pinnedAt: 1 }]]),
}
const bind = (old: SlotPins, index: number) => {
  const transcript = vectors.cases[index]
  const input = wireMessage(fromHex(transcript.handshakeHash))
  assert.equal(hex(input), transcript.proof)
  assert.ok(verifyP256(fromHex(vectors.devicePublic), fromHex(transcript.signature), input))
  return mergePins(old, fromHex(transcript.hostStaticPublic), decodePins(fromHex(transcript.hostToGuest[0].plaintext))!, index + 2)
}

test("A introduces B, B drops A, a late frame from A cannot reintroduce it", () => {
  const first = bind(initial, 0)
  assert.deepEqual([...first.live.keys()], [hostId(a.hostKey), hostId(b.hostKey)])
  assert.equal(first.live.get(hostId(a.hostKey))!.pinnedAt, 1)
  const second = bind({ ...first, lastHostId: hostId(a.hostKey) }, 1)
  assert.deepEqual([...second.live.keys()], [hostId(b.hostKey), hostId(c.hostKey)])
  assert.equal(second.lastHostId, undefined)
  assert.throws(() => bind(second, 0), { kind: "stale" })
  const later = mergePins(second, b.hostKey, { add: [b, a], drop: [] }, 31 * 86400000)
  assert.deepEqual(later, second, "omission and stale additions leave trust unchanged")
  assert.equal(later.dropped.has(hostId(a.hostKey)), true)
})

test("a fresh key may take a runner id only after a drop, including in the same frame", () => {
  const old = bind(initial, 0)
  old.live.get(hostId(a.hostKey))!.name = "Studio"
  const replacement = { ...a, hostKey: c.hostKey }
  assert.throws(() => mergePins(old, b.hostKey, { add: [b, replacement], drop: [] }, 3), { kind: "protocol" })
  const next = mergePins(old, b.hostKey, { add: [b, replacement], drop: [a.hostKey] }, 3)
  assert.equal(next.live.get(hostId(c.hostKey))!.runnerId, a.runnerId)
  assert.equal(next.live.get(hostId(c.hostKey))!.name, undefined)
  assert.throws(() => mergePins(next, b.hostKey, { add: [{ ...b, runnerId: c.runnerId }], drop: [] }, 4), { kind: "protocol" })
  assert.throws(() => mergePins(next, b.hostKey, { add: [c], drop: [] }, 4), { kind: "protocol" })
  assert.equal(old.dropped.size, 0)
})

test("even unseen drops persist and a conflicting union never partially mutates storage", () => {
  const prior = mergePins(initial, a.hostKey, { add: [a], drop: [c.hostKey] }, 2)
  assert.deepEqual(mergePins(prior, a.hostKey, { add: [a, c], drop: [] }, 3), prior)
  const full = { ...prior, dropped: new Set(Array.from({ length: 1024 }, (_, i) => String(i))) }
  assert.throws(() => mergePins(full, a.hostKey, { add: [a, b], drop: [c.hostKey] }, 3), { kind: "protocol" })
  assert.equal(full.live.size, 1)
  assert.equal(full.dropped.size, 1024)
  const crowded = structuredClone(prior)
  for (let i = 1; i < 65; i++) crowded.live.set(String(i), { hostKey: c.hostKey, runnerId: String(i), pinnedAt: 1 })
  assert.throws(() => bind(crowded, 0), { kind: "protocol" })
  assert.equal(crowded.live.size, 65)
})
