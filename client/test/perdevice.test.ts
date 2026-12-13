// SPDX-License-Identifier: GPL-3.0-or-later
// One device can't hold every pair with bootstrap connections (security review 12-09, finding 7).
import { newPhone } from "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { drive, pair, wire, world } from "./fixture.ts"

test("a device's fifth bound bootstrap connection closes its oldest; its wire connections and other devices' stay", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const phone = newPhone()
  const { guest: other } = await phone(() => w.guest())
  await phone(() => pair(w, other))
  const { c } = await wire(w, guest)
  const theirs = await drive(w.clock, phone(() => other.bootstrap()))
  const sessions = []
  for (let i = 0; i < 5; i++) sessions.push(await drive(w.clock, guest.bootstrap()))
  await w.clock.advance(500)
  assert.equal(w.host.count.bootstrap, 5, "this device's four newest, and the other device's one")
  // The oldest is closed: a call on it is refused with its ending.
  const error = await drive(w.clock, sessions[0]!.manifest().catch((e: unknown) => e))
  assert.deepEqual([(error as { ending?: { code: number; reason: string } }).ending?.code, (error as { ending?: { reason: string } }).ending?.reason], [4008, "replaced"])
  assert.equal((await drive(w.clock, sessions[4]!.manifest())).build, "b1")
  assert.equal((await drive(w.clock, theirs.manifest())).build, "b1")
  assert.equal(c.channel.open, true)
})
