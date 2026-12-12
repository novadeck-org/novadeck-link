// SPDX-License-Identifier: GPL-3.0-or-later
import "fake-indexeddb/auto"
import assert from "node:assert/strict"
import { test } from "node:test"
import { deleteStorage, openGuest } from "../src/guest/index.ts"
import { drive, pair, world } from "./fixture.ts"
import { trackStorage } from "./idb-clock.ts"
import { link } from "./browser/reader.ts"

const page = new EventTarget()
Object.assign(globalThis, {
  document: page,
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
})

test("200 ms per database open does not consume the simulated proof deadline", async () => {
  await deleteStorage()
  const w = world()
  const guest = await openGuest(link(w))
  const device = await pair(w, guest)
  const restore = trackStorage(200)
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
