// SPDX-License-Identifier: GPL-3.0-or-later
// Exercise the shipped guest path (no storage override) in two browser tabs.
import { hostId } from "../../src/pins.ts"
import { deleteStorage, openGuest, stored } from "../../src/guest/index.ts"
import { commitPins, readSlot, save, transaction } from "../../src/guest/pin-store.ts"
import { checked, snapshot, Vault } from "../../src/guest/vault.ts"
import { generateHostKey } from "../../src/host/index.ts"
import { drive, origin, pair, slot, world, type World } from "../fixture.ts"
import { newKey } from "../raw.ts"

export const link = (w: World) => {
  globalThis.fetch = async () => Response.json({
    relay: "novadeck-link", configured: true, drained: false, layout: "wildcard",
    channels: [2], protocols: ["v1"], maxHosts: 16, ...w.relay.limits,
  })
  return { slot, origin, hostKey: w.hostPublicKey, clock: w.clock, webSocket: w.relay.guestSocket }
}
const expectError = async (result: Promise<unknown>, kind: string) => {
  try { await result } catch (error) {
    // The packed public entry and the internal source fixture have distinct constructors.
    if (error instanceof Error && error.name === "LinkError" && "kind" in error && error.kind === kind) return
    throw error
  }
  throw new Error("expected " + kind)
}

let finish: () => Promise<void>
export const startReader = async () => {
  await deleteStorage()
  const w = world()
  const guest = await openGuest(link(w))
  const device = await pair(w, guest)
  const current = (await snapshot(slot, origin))!
  const a = { hostKey: w.hostPublicKey, runnerId: current.pins.live.get(hostId(w.hostPublicKey))!.runnerId! }
  const b = { hostKey: generateHostKey().publicKey, runnerId: crypto.randomUUID() }
  const source = { slot, origin, hostKey: a.hostKey, device: current.active!, generation: current.pins.generation }
  const conn = await drive(w.clock, guest.connect())
  const response = new Promise(resolve => conn.channel.listen(resolve))
  conn.channel.send(JSON.stringify({ token: conn.token }))
  if (await drive(w.clock, response) !== '{"ok":true}') throw new Error("wire")
  await conn.acceptWire({ channel: conn.channel, deviceId: device.id, runnerId: a.runnerId })
  const foreign = await drive(w.clock, guest.prepare())
  await commitPins(source, { add: [a, b], drop: [] })
  const other = await openGuest({ slot, origin })
  if ((await other.hosts()).length !== 2) throw new Error("peer missing")
  await expectError(other.connect({ prepared: foreign }), "protocol")
  await expectError(guest.connect({ prepared: foreign }), "protocol")
  const prepared = await drive(w.clock, guest.prepare({ hostId: hostId(a.hostKey) }))
  const survivor = await openGuest({ ...link(w), hostKey: b.hostKey })
  if (!survivor.pinned) throw new Error("candidate")
  await expectError(openGuest({ slot, origin, hostKey: generateHostKey().publicKey }), "pin-mismatch")
  finish = async () => {
    const end = await conn.ended
    if (end.reason !== "removed" || conn.channel.open) throw new Error("old channel left open")
    const count = w.relay.pairs.length
    await expectError(guest.connect({ prepared }), "pin-mismatch")
    await expectError(guest.prepare({ hostId: hostId(a.hostKey) }), "pin-mismatch")
    await expectError(openGuest(link(w)), "pin-mismatch")
    if (w.relay.pairs.length !== count) throw new Error("dialled removed host")
    const again = await openGuest({ slot, origin })
    if ((await again.hosts())[0]?.hostId !== hostId(b.hostKey) || (await stored({ slot, origin })).device?.id !== device.id) throw new Error("lost survivor")
    await again.forget()
    if ((await stored({ slot, origin })).pinned) throw new Error("forget")
  }
}

export const dropFirst = async () => {
  const { active, pins } = (await snapshot(slot, origin))!
  const [a, b] = [...pins.live.values()]
  await commitPins({ slot, origin, generation: pins.generation, hostKey: b!.hostKey, device: active! },
    { add: [{ hostKey: b!.hostKey, runnerId: b!.runnerId! }], drop: [a!.hostKey] })
}

export const finishReader = () => finish()

export const attempts = async () => {
  await deleteStorage()
  const w = world()
  const guest = await openGuest(link(w))
  const active = await pair(w, guest)
  w.runner.unreplaceable.add(active.id)
  const failed = await drive(w.clock, guest.signIn({ code: "bad", name: "replacement" }))
  if (failed.ok || failed.reason !== "bad-proof" || (await guest.device())?.id !== active.id) throw new Error("lost active")
  const { pins, active: old } = (await snapshot(slot, origin))!
  const vault = new Vault(slot, origin, w.hostPublicKey, pins)
  const pending = await vault.reserve({ ...await newKey(), origin, name: "new", createdAt: Date.now(), state: "pending" }, old)
  const reset = vault.abandon(pending)
  await vault.markSent(pending) // Simulate a crash before dispatch.
  const second = await openGuest(link(w))
  const result = await drive(w.clock, second.settle())
  if (result.outcome !== "error" || result.kind !== "unresolved") throw new Error("lost attempt")
  await expectError(drive(w.clock, second.signIn({ code: "different", name: "other" })), "unresolved")
  if ((await vault.records()).pending?.id !== pending.id) throw new Error("overwritten")
  const { told } = await drive(w.clock, second.signOut())
  const after = (await snapshot(slot, origin))!
  if (told || !w.runner.revoked.has(active.id) || after.active || after.pending || after.pins.generation === pins.generation ||
      after.pins.warnings?.length !== 1) throw new Error("sign-out fence")
  const lateAnswer = (device: typeof pending, generation: string) => {
    const hostKey = w.hostPublicKey
    const runnerId = pins.live.get(hostId(hostKey))!.runnerId!
    return checked(commitPins({ slot, origin, generation, hostKey, device, attemptId: device.attemptId! },
      { add: [{ hostKey, runnerId }], drop: [] }))
  }
  await expectError(lateAnswer(pending, pins.generation), "pin-mismatch")
  if (await reset() !== "changed") throw new Error("reset raced sign-out")
  const reopened = await openGuest(link(w))
  if (!await (await reopened.warning())?.acknowledge()) throw new Error("missing warning")
  w.runner.loseNextAnswer = true
  w.runner.codes.add("lost")
  await expectError(drive(w.clock, reopened.signIn({ code: "lost", name: "phone" })), "ended")
  const lost = (await snapshot(slot, origin))!.pending!
  const staleReset = new Vault(slot, origin, w.hostPublicKey, after.pins).abandon(lost)
  if (!lost.sent) throw new Error("missing dispatch marker")
  if ((await drive(w.clock, reopened.settle())).outcome !== "paired") throw new Error("did not recover")
  if (await staleReset() !== "changed") throw new Error("reset raced promotion")
  const signedOut = await drive(w.clock, reopened.signOut())
  if (!signedOut.told || !w.runner.revoked.has(lost.id)) {
    throw new Error("sign-out: " + JSON.stringify({ signedOut, revoked: w.runner.revoked.has(lost.id), last: w.events.slice(-4), pair: w.relay.pairs.at(-1)?.stats }))
  }
  const next = await openGuest(link(w))
  await pair(w, next)
  const before = (await snapshot(slot, origin))!
  const replacement = new Vault(slot, origin, w.hostPublicKey, before.pins)
  const row = await replacement.reserve({ ...await newKey(), origin, name: "last", createdAt: Date.now(), state: "pending" }, before.active)
  const abandon = replacement.abandon(row)
  if (await abandon() !== "unconfirmed" || await abandon() !== "changed") throw new Error("reset was not one-shot")
  await expectError(lateAnswer(row, before.pins.generation), "pin-mismatch")
  const state = (await snapshot(slot, origin))!
  if (state.pins.generation === before.pins.generation || state.pending || state.active?.id !== before.active?.id ||
      state.pins.warnings?.[0] !== row.attemptId) throw new Error("reset overwrote active")
  state.pins.signingOut = { generation: state.pins.generation, active: state.active! }
  await transaction(tx => save(tx, state.pins))
  if ((await stored({ slot, origin })).device || (await readSlot(slot))?.signingOut) throw new Error("abandoned sign-out")
  if ((await readSlot(slot))?.warnings?.[0] !== row.attemptId) throw new Error("lost earlier warning")
  const recovered = await openGuest(link(w))
  const first = await recovered.warning()
  if (!first || !await first.acknowledge() || await first.acknowledge()) throw new Error("stale acknowledgment")
  if (!await (await recovered.warning())?.acknowledge() || await recovered.warning()) throw new Error("lost second warning")
}
