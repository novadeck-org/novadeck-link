// SPDX-License-Identifier: GPL-3.0-or-later
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { b64u } from "../src/bytes.ts"
import { generateHostKey, knockOf } from "../src/host/index.ts"
import { devices, drive, pair, wire, world } from "./fixture.ts"

test("pair, connect in wire mode, talk, fetch the build, sign out", async () => {
  const w = world()
  const { guest } = await w.guest()
  assert.equal(guest.pinned, false)
  const device = await pair(w, guest)
  assert.equal(device.state, "active")
  assert.equal(guest.pinned, true, "pinned after the first successful handshake")
  assert.ok(w.runner.devices.has(device.id))

  const { c, received } = await wire(w, guest)
  assert.deepEqual(JSON.parse(received[0] as string), { ok: true })
  c.channel.send("hello")
  await w.clock.advance(100)
  assert.equal(received[1], "hello")
  c.channel.send(new Uint8Array([1, 2, 3]))
  await w.clock.advance(100)
  assert.deepEqual(JSON.parse(received[2] as string), { got: 3 })

  const build = await drive(w.clock, guest.fetchBuild())
  assert.equal(build.files.size, 2)
  assert.equal(build.files.get("assets/app.js")?.length, 300_000)

  const out = await drive(w.clock, guest.signOut())
  assert.equal(out.told, true)
  assert.deepEqual(w.runner.signOuts, [device.id])
  assert.equal((await devices(guest.origin)).length, 0)
  const ending = await drive(w.clock, c.ended)
  assert.deepEqual([ending.code, ending.reason], [1000, "removed"])
})

test("signOut is told only once the computer signed the device out: its answer waits for it", async () => {
  const w = world()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  const { c } = await wire(w, guest)
  // The runner's sign-out takes its time to commit.
  const started = Promise.withResolvers<void>()
  const committed = Promise.withResolvers<void>()
  const signOut = w.runner.bootstrap.signOut
  w.runner.bootstrap.signOut = async (id) => {
    started.resolve()
    await committed.promise
    return signOut(id)
  }
  let told: boolean | undefined
  const out = guest.signOut().then((answer) => (told = answer.told))
  // Start the artificial stall at the runner. Jumping straight to five seconds
  // can expire the proof deadline while WebCrypto is still signing hello.
  await drive(w.clock, started.promise)
  await w.clock.advance(5_000)
  assert.equal(told, undefined, "no answer before the commit")
  committed.resolve()
  await drive(w.clock, out)
  assert.equal(told, true)
  assert.deepEqual(w.runner.signOuts, [device.id])
  // The local generation fence closed the old wire before the network reply.
  assert.equal((await drive(w.clock, c.ended)).reason, "removed")
})

test("signOut the computer failed to commit says it wasn't told, and the device stays", async () => {
  const w = world()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  w.runner.bootstrap.signOut = () => {
    throw new Error("the store is read-only")
  }
  const out = await drive(w.clock, guest.signOut())
  assert.deepEqual(out, { told: false })
  assert.ok(w.runner.devices.has(device.id))
})

/** A bootstrap session's own requests, as the guest makes them (`signOut` casts the same way). */
type RawSession = {
  request(header: Record<string, unknown>): Promise<{ readonly header: Record<string, unknown> }>
  close(): void
}

test("a sign-out is answered ok on its own connection, which the device's revocation spares", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const session = (await drive(w.clock, guest.bootstrap())) as unknown as RawSession
  // The runner's revocation closes every connection of the device, as the real one does.
  const answer = await drive(w.clock, session.request({ op: "sign-out" }))
  assert.equal(answer.header["ok"], true)
  session.close()
})

test("a sign-out that failed after the device was revoked ends its connection all the same", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const signOut = w.runner.bootstrap.signOut
  w.runner.bootstrap.signOut = (id) => {
    // Revoked, then a later step of the runner's fails.
    void signOut(id)
    throw new Error("a listener failed")
  }
  const session = (await drive(w.clock, guest.bootstrap())) as unknown as RawSession
  const answer = await drive(w.clock, session.request({ op: "sign-out" }))
  assert.equal(answer.header["refused"], "error")
  // No more answers on it: a revoked device's connection is gone.
  await assert.rejects(drive(w.clock, session.request({ op: "page.manifest" })))
})

test("signOut against a computer rebound to a new key says it wasn't told", async () => {
  const w = world()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  w.relay.knock = b64u(knockOf(generateHostKey().publicKey))
  const cancel = new AbortController()
  const out = await drive(w.clock, guest.signOut({
    signal: cancel.signal,
    onState(state) { if (state === "waiting") cancel.abort() },
  }))
  assert.ok(cancel.signal.aborted, "waited for the original computer")
  assert.deepEqual(out, { told: false })
  assert.deepEqual(w.runner.signOuts, [], "the computer never heard it")
  assert.ok(w.runner.devices.has(device.id))
  assert.equal((await devices(guest.origin)).length, 0, "deleted here all the same")
})

test("signOut that meets the computer revoking the device: the 4002 revoked close says told", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const known = w.runner.bootstrap.device
  // The computer lets the hello through, then (once the session is bound) revokes the device
  // before the sign-out arrives.
  w.runner.bootstrap.device = (id) => {
    w.clock.setTimeout(() => w.host.closeDevice(id), 0)
    return known(id)
  }
  const out = await drive(w.clock, guest.signOut())
  assert.deepEqual(out, { told: true })
  assert.deepEqual(w.runner.signOuts, [], "the sign-out itself never reached the runner")
})
