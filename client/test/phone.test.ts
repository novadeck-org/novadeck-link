// SPDX-License-Identifier: GPL-3.0-or-later
import "fake-indexeddb/auto"
import assert from "node:assert/strict"
import { test } from "node:test"
import { deleteStorage, openGuest } from "../src/guest/index.ts"
import { drive, pair, world, type World } from "./fixture.ts"
import { hostId } from "../src/pins.ts"
import { trackStorage } from "./idb-clock.ts"
import { snapshot } from "../src/guest/vault.ts"
import { pool } from "./browser/pool.ts"
import { link } from "./browser/reader.ts"

const page = new EventTarget()
Object.assign(globalThis, {
  document: page,
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
})

test("1500 ms per database open does not consume the simulated proof deadline", async () => {
  await deleteStorage()
  const w = world()
  const guest = await openGuest(link(w))
  const device = await pair(w, guest)
  const restore = trackStorage(1500)
  try {
    assert.deepEqual(await drive(w.clock, guest.signOut()), { told: true })
    assert.ok(w.runner.revoked.has(device.id))
  } finally { restore() }
})

test("a channel 1 host gets no code, key or proof", async () => {
  await deleteStorage()
  const w = world({ pool: false })
  const guest = await openGuest(link(w))
  w.runner.codes.add("old")
  await assert.rejects(drive(w.clock, guest.signIn({ code: "old", name: "phone" })), {
    kind: "ended", ending: { code: 4005, reason: "update-host", advice: "update-host" },
  })
  assert.equal(guest.pinned, false)
  assert.deepEqual(w.runner.spent, [])
  assert.equal(w.runner.devices.size, 0)
})

test("an expired first QR can be replaced only while the pin is still provisional and the store empty", async () => {
  await deleteStorage()
  const a = world()
  const b = world({ clock: a.clock })
  const guest = await openGuest(link(a))
  assert.deepEqual(await drive(a.clock, guest.signIn({ code: "expired", name: "phone" })), { ok: false, reason: "code" })
  const read = () => snapshot(guest.slot, guest.origin)
  const generation = (await read())!.pins.generation
  const next = await openGuest(link(b))
  assert.equal(next.pinned, false)
  assert.equal((await read())!.pins.generation, generation)
  await pair(b, next)
  assert.notEqual((await read())!.pins.generation, generation)
  await assert.rejects(guest.signIn({ code: "late", name: "phone" }), { kind: "pin-mismatch" })
  await assert.rejects(openGuest(link(a)), { kind: "pin-mismatch" })
  await assert.rejects(next.forget({ onlyIfUnpaired: true }), { kind: "pin-mismatch" })
  await drive(b.clock, next.signOut())
  await assert.rejects(openGuest(link(a)), { kind: "pin-mismatch" })
  const saved = await openGuest(link(b))
  await assert.rejects(saved.forget({ onlyIfUnpaired: true }), { kind: "pin-mismatch" })
  await assert.rejects(openGuest(link(a)), { kind: "pin-mismatch" })
})

test("guarded Forget clears an expired first contact", async () => {
  await deleteStorage()
  const w = world()
  const guest = await openGuest(link(w))
  await drive(w.clock, guest.signIn({ code: "expired", name: "phone" }))
  await guest.forget({ onlyIfUnpaired: true })
  assert.equal(guest.pinned, false)
  assert.equal(await snapshot(guest.slot, guest.origin), undefined)
})

test("Forget on a signed-out phone cannot erase a drop and pair the removed machine", async () => {
  await deleteStorage()
  const c = world()
  const runnerId = crypto.randomUUID()
  let a!: World
  a = world({ clock: c.clock, pool: { runnerId, pins: () => ({
    add: [{ runnerId, hostKey: a.hostPublicKey }], drop: [c.hostPublicKey],
  }) } })
  const guest = await openGuest(link(a))
  await pair(a, guest)
  const read = async () => (await snapshot(guest.slot, guest.origin))!.pins
  const pins = await read()
  assert.ok(pins.dropped.has(hostId(c.hostPublicKey)))
  assert.equal(pins.live.get(hostId(a.hostPublicKey))?.runnerId, runnerId)
  assert.deepEqual(await drive(a.clock, guest.signOut()), { told: true })
  const removed = { kind: "pin-mismatch", removed: true }
  await assert.rejects(openGuest(link(c)), removed)
  const held = await openGuest({ slot: guest.slot, origin: guest.origin })
  assert.equal(await held.device(), null)
  assert.equal(await held.warning(), null)
  await assert.rejects(held.forget({ onlyIfUnpaired: true }), { kind: "pin-mismatch" })
  assert.deepEqual((await read()).dropped, pins.dropped)
  await assert.rejects(openGuest(link(c)), removed)
  assert.equal(c.relay.pairs.length, 0)
})

test("a fresh QR cannot overwrite a pending key reserved after opening the link", async () => {
  await deleteStorage()
  const a = world()
  const b = world({ clock: a.clock })
  const guest = await openGuest(link(a))
  await drive(a.clock, guest.signIn({ code: "expired", name: "phone" }))
  const other = await openGuest(link(b))
  a.runner.loseNextAnswer = true
  await assert.rejects(pair(a, guest), { kind: "ended" })
  await assert.rejects(other.signIn({ code: "x", name: "phone" }), { kind: "unresolved" })
  await assert.rejects(openGuest(link(b)), { kind: "pin-mismatch" })
  assert.equal((await guest.device())?.state, "pending")
  assert.equal(b.relay.pairs.length, 0)
})

test("select, fail over, refresh and remove pinned machines", pool)
