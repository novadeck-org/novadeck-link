// SPDX-License-Identifier: GPL-3.0-or-later
import "./node-page.ts"
import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import { requestPair, requestUnpair } from "../src/guest/index.ts"
import { beforeSignOut, mergePins, read, save, transaction } from "../src/guest/pin-store.ts"
import { generateHostKey } from "../src/host/index.ts"
import { devices, drive, origin, pair, slot, wire, world } from "./fixture.ts"

const messages: string[] = []
function install(userAgent = "Test NovadeckApp/1", main = true, liveOrigin = origin) {
  const page = {
    location: { origin: liveOrigin }, navigator: { userAgent },
    novadeck: { postMessage: (text: string) => { messages.push(text) } },
  }
  Object.assign(globalThis, { window: Object.assign(page, { top: main ? page : {} }) })
}
afterEach(() => {
  messages.length = 0
  Reflect.deleteProperty(globalThis, "window")
})

test("only the top app page routes the two fixed actions", () => {
  for (const agent of ["Test", "NovadeckApp/10", "NotNovadeckApp/1", "NovadeckApp/1.1"]) {
    install(agent)
    assert.equal(requestPair(), false)
    assert.equal(requestUnpair(), false)
  }
  install(undefined, false)
  assert.equal(requestUnpair(), false)
  install()
  assert.equal(requestPair(), true)
  assert.equal(requestUnpair(), true)
  assert.deepEqual(messages, ["1 pair", "1 unpair"])
})

for (const reason of ["moved", "revoked"]) {
  test("only the authenticated " + reason + " close retires the native view", async () => {
    install()
    const w = world()
    const { guest } = await w.guest()
    const device = await pair(w, guest)
    const first = await wire(w, guest)
    w.relay.pairs.at(-1)!.close(4002, reason, "relay")
    await drive(w.clock, first.c.ended)
    assert.deepEqual(messages, [])
    assert.deepEqual(await guest.device(), device)
    const second = await wire(w, guest)
    w.host.closeDevice(device.id, 4002, reason)
    await drive(w.clock, second.c.ended)
    assert.equal(await guest.device(), null)
    assert.deepEqual(messages, ["1 signedOut " + reason])
  })
}

test("revoking a pending key never retires the native view", async () => {
  install()
  const w = world()
  const { guest } = await w.guest()
  w.runner.codes.add("once")
  w.runner.loseNextAnswer = true
  await assert.rejects(drive(w.clock, guest.signIn({ code: "once", name: "phone" })))
  assert.equal((await guest.device())?.state, "pending")
  assert.equal(await beforeSignOut(slot), "device")
  w.runner.bootstrap.device = () => ({ refused: "revoked" })
  await drive(w.clock, guest.settle())
  assert.equal(await guest.device(), null)
  assert.deepEqual(messages, [])
})

test("a guest for another origin cannot retire this view", async () => {
  install(undefined, true, "https://other.invalid")
  const w = world()
  const { guest } = await w.guest()
  const device = await pair(w, guest)
  const { c } = await wire(w, guest)
  w.host.closeDevice(device.id)
  await drive(w.clock, c.ended)
  assert.deepEqual(messages, [])
})

test("a dedicated sign-out owns the result and never reports a second retirement", async () => {
  install()
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  assert.equal(await beforeSignOut(slot), "device")
  assert.deepEqual(await drive(w.clock, guest.signOut()), { told: true })
  assert.equal(await beforeSignOut(slot), "empty")
  assert.equal(await beforeSignOut("different"), "uncertain")
  assert.deepEqual(messages, [])
})

test("a pin gets a label from its successful wire answer and keeps it across a view refresh", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const [before] = await guest.hosts()
  assert.equal(before?.name, undefined)
  for (const name of [" ", "x".repeat(65), "left\nright", "a\u202eb"]) {
    const { c } = await wire(w, guest, name)
    c.channel.close()
    await drive(w.clock, c.ended)
    assert.deepEqual(await guest.hosts(), [before])
  }
  const { c } = await wire(w, guest, "Studio")
  c.channel.close()
  await drive(w.clock, c.ended)
  const session = await drive(w.clock, guest.bootstrap())
  session.close()
  const reopened = (await w.guest()).guest
  assert.deepEqual(await reopened.hosts(), [{ ...before, name: "Studio" }])
})

test("an encrypted revoked hello for the active key reports retirement on cold start", async () => {
  install()
  const w = world()
  await pair(w, (await w.guest()).guest)
  const { guest } = await w.guest()
  w.runner.bootstrap.device = () => ({ refused: "revoked" })
  await assert.rejects(drive(w.clock, guest.bootstrap()), { kind: "unpaired" })
  assert.equal(await guest.device(), null)
  assert.deepEqual(messages, ["1 signedOut revoked"])
})

test("revoking the active key during replacement preserves the pending key and its native store", async () => {
  install()
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const { c } = await wire(w, guest)
  w.runner.loseNextAnswer = true
  await assert.rejects(pair(w, guest, "replacement"), { kind: "ended" })
  const end = await drive(w.clock, c.ended)
  assert.equal(end.reason, "revoked")
  assert.deepEqual((await devices(origin)).map(row => row.state), ["pending"])
  assert.deepEqual(messages, [])
})

test("an unacknowledged warning survives re-pairing and active revocation", async () => {
  install()
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const device = w.runner.bootstrap.device
  w.runner.bootstrap.device = () => ({ refused: "unknown" })
  assert.deepEqual(await drive(w.clock, guest.signOut()), { told: false })
  assert.equal(await beforeSignOut(slot), "uncertain")
  w.runner.bootstrap.device = device
  const next = (await w.guest()).guest
  const active = await pair(w, next)
  assert.ok(await next.warning())
  const { c } = await wire(w, next)
  w.host.closeDevice(active.id)
  await drive(w.clock, c.ended)
  assert.equal(await next.device(), null)
  assert.equal(await beforeSignOut(slot), "uncertain")
  assert.deepEqual(messages, [])
})

test("an unfinished sign-out fence with no keys is still uncertain", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  await drive(w.clock, guest.signOut())
  assert.equal(await beforeSignOut(slot), "empty")
  await transaction(async tx => {
    const pins = (await read(tx, slot))!
    await save(tx, { ...pins, signingOut: { generation: pins.generation } })
  })
  assert.equal(await beforeSignOut(slot), "uncertain")
})

test("another slot on the same origin prevents retirement even after this key is revoked", async () => {
  install()
  const w = world()
  const { guest } = await w.guest()
  const key = await pair(w, guest)
  const { c } = await wire(w, guest)
  await transaction(async tx => {
    const pins = (await read(tx, slot))!
    await save(tx, { ...pins, slot: "a".repeat(26), warnings: ["AAAAAAAAAAAAAAAAAAAAAA"] })
  })
  w.host.closeDevice(key.id)
  await drive(w.clock, c.ended)
  assert.equal(await guest.device(), null)
  assert.equal(await beforeSignOut(slot), "uncertain")
  assert.deepEqual(messages, [])
})

test("wire admission updates only its own name and clears a missing or invalid replacement", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  const self = { runnerId: w.runnerId, hostKey: w.hostPublicKey }
  const peer = { runnerId: crypto.randomUUID(), hostKey: generateHostKey().publicKey }
  await transaction(async tx => {
    const pins = (await read(tx, slot))!
    await save(tx, mergePins(pins, self.hostKey, { add: [self, peer], drop: [] }, 1))
  })
  for (const name of ["Studio", undefined, "Office", "  "]) {
    const { c } = await wire(w, guest, name)
    c.channel.close()
    await drive(w.clock, c.ended)
    const hosts = await guest.hosts()
    assert.equal(hosts.length, 2)
    assert.equal(hosts.find(host => host.runnerId === peer.runnerId)!.name, undefined)
    assert.equal(hosts.find(host => host.runnerId === self.runnerId)!.name, name?.trim() || undefined)
  }
})

for (const stage of ["hello", "sign-out"]) {
  test("sign-out cancellation bounds the in-flight " + stage + " request", async () => {
    const w = world()
    const { guest } = await w.guest()
    await pair(w, guest)
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const stall = () => {
      started.resolve()
      return new Promise<never>(() => {})
    }
    if (stage === "hello") w.runner.bootstrap.device = stall
    else w.runner.bootstrap.signOut = stall
    const result = guest.signOut({ signal: controller.signal })
    await drive(w.clock, started.promise)
    controller.abort()
    assert.deepEqual(await drive(w.clock, result, 2000), { told: false })
    assert.deepEqual(await devices(origin), [])
    assert.equal(await beforeSignOut(slot), "uncertain")
  })
}
