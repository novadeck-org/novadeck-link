// SPDX-License-Identifier: GPL-3.0-or-later
// Which closes a phone may act on (security review 12-09, findings 4 and 5): a socket's close code
// is anyone's on the path to send, the relay's included; only the computer's own close frame, read
// inside the channel, says the phone is unpaired or was signed out.
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { adviseClose } from "../src/close.ts"
import { devices, drive, pair, wire, world } from "./fixture.ts"

test("only a signed 4002 is `unpaired`; the relay's knock refusal is `not-this-relay`; any other unsigned 4002 reconnects", () => {
  assert.equal(adviseClose(4002, "revoked", true, true).advice, "unpaired")
  assert.equal(adviseClose(4002, "signed-out", true, true).advice, "unpaired")
  assert.equal(adviseClose(4002, "revoked", true).advice, "reconnect")
  assert.equal(adviseClose(4002, "signed-out", true, false).advice, "reconnect")
  assert.equal(adviseClose(4002, "unknown-phone", true).advice, "not-this-relay")
  // 4006 stays a wait, signed or not.
  assert.equal(adviseClose(4006, "handshake", true).advice, "retry-after")
  assert.equal(adviseClose(4006, "budget retry=30", true, true).advice, "retry-after")
})

test("a relay that closes a wire connection 4002 revoked itself: reconnect, and the device stays", async () => {
  const w = world()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  const { c } = await wire(w, guest)
  w.relay.pairs.at(-1)!.close(4002, "revoked", "relay")
  const ending = await drive(w.clock, c.ended)
  assert.deepEqual([ending.code, ending.advice], [4002, "reconnect"])
  assert.deepEqual(await guest.device(), device)
  assert.ok(w.runner.devices.has(device.id))
})

test("the computer's own revoke is still `unpaired`", async () => {
  const w = world()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  const { c } = await wire(w, guest)
  w.host.closeDevice(device.id)
  const ending = await drive(w.clock, c.ended)
  assert.deepEqual([ending.code, ending.reason, ending.advice], [4002, "revoked", "unpaired"])
})

test("a relay that drops the sign-out's answer and closes 4002 signed-out itself: not told", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const known = w.runner.bootstrap.device
  // Once the hello is answered, the relay swallows what the computer writes next (the sign-out's
  // answer and its close frame) and closes the pair with a 4002 of its own.
  w.runner.bootstrap.device = (id) => {
    const p = w.relay.pairs.at(-1)!
    const forward = p.fromHost.bind(p)
    let answered = false
    p.fromHost = (data) => {
      if (!answered) {
        answered = true
        return forward(data)
      }
      p.close(4002, "signed-out", "relay")
    }
    return known(id)
  }
  const out = await drive(w.clock, guest.signOut())
  assert.deepEqual(out, { told: false })
  assert.equal((await devices(guest.origin)).length, 0, "deleted here all the same")
})
