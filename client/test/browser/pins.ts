// SPDX-License-Identifier: GPL-3.0-or-later
import { b64u, random } from "../../src/bytes.ts"
import { acknowledgeAttempt, commitPins, confirmPin, PinError, readSlot, type PinSource } from "../../src/guest/pin-store.ts"
import { databaseName, indexedDbStorage, request, run, type DeviceRecord } from "../../src/guest/store.ts"
import { generateHostKey } from "../../src/host/index.ts"
import { hostId } from "../../src/pins.ts"
import { origin, slot } from "../fixture.ts"
import { newKey } from "../raw.ts"

const rejected = async (result: Promise<unknown>, kind: PinError["kind"]) => {
  try {
    await result
  } catch (error) {
    if (error instanceof PinError && error.kind === kind) return
    throw error
  }
  throw new Error(`expected ${kind}`)
}
const uuid = (i: number) => `12345678-9abc-4def-8123-00000000000${i}`
const version = async () => (await indexedDB.databases()).find((d) => d.name === databaseName)?.version

const attemptId = b64u(new Uint8Array(16).fill(42))

export const singletonWarning = async () => {
  const storage = indexedDbStorage()
  const [device] = await storage.devices(origin)
  const old = (await storage.getPin(slot))!
  const seed = (lastAttempt: unknown) => run(["pins"], "readwrite", tx =>
    request(tx.objectStore("pins").put({ ...old, lastAttempt })))
  for (const bad of [null, { attemptId, outcome: "unknown" }, { attemptId: "short", outcome: "denied" }, { attemptId, outcome: "denied", extra: true }]) {
    await seed(bad)
    await rejected(readSlot(slot), "storage")
  }
  await seed({ attemptId, outcome: "unconfirmed" })
  const initialized = (await readSlot(slot))!
  if ((await readSlot(slot))?.lastAttempt?.attemptId !== attemptId) throw new Error("lost warning on generation initialization")
  const self = { hostKey: old.hostKey, runnerId: uuid(1) }
  await commitPins({ slot, origin, generation: initialized.generation, hostKey: old.hostKey, device: device! }, { add: [self], drop: [] })
  return attemptId
}

export const warningAfterReload = async () => {
  const pins = (await readSlot(slot))!
  const [device] = await rows()
  return { version: await version(), lastAttempt: pins.lastAttempt, id: device?.id, state: device?.state }
}

export const dismissWarning = async () => {
  const { generation } = (await readSlot(slot))!
  if (await acknowledgeAttempt(slot, b64u(random(16)), attemptId)) throw new Error("stale generation")
  if (await acknowledgeAttempt(slot, generation, b64u(random(16)))) throw new Error("wrong attempt")
  return acknowledgeAttempt(slot, generation, attemptId)
}

export const migratePins = async () => {
  const storage = indexedDbStorage()
  const [device] = await storage.devices(origin)
  const old = (await storage.getPin(slot))!
  const a = { hostKey: old.hostKey, runnerId: uuid(1) }
  const b = { hostKey: generateHostKey().publicKey, runnerId: uuid(2) }
  const c = { hostKey: generateHostKey().publicKey, runnerId: uuid(3) }
  const [first, second] = await Promise.all([readSlot(slot), readSlot(slot)])
  if (!first || first.generation !== second?.generation) throw new Error("racing initialization")
  const source: PinSource = { slot, origin, generation: first.generation, hostKey: a.hostKey, device: device! }
  await rejected(confirmPin(slot, b.hostKey), "pin-mismatch")
  // A failure after a successful write still rolls the entire transaction back.
  await rejected(run(["pins", "devices"], "readwrite", async (tx) => {
    if (tx.durability !== "strict") throw new Error("weak durability")
    await request(tx.objectStore("pins").delete(slot))
    await request(tx.objectStore("devices").delete(device!.id))
    throw new PinError("storage")
  }), "storage")
  await commitPins(source, { add: [a], drop: [] })
  if (await version() !== 1) throw new Error("singleton upgraded")
  const held = await request(indexedDB.open(databaseName, 1))
  try {
    await rejected(commitPins(source, { add: [a, b], drop: [] }), "storage")
  } finally {
    held.close()
  }
  if ((await readSlot(slot))?.live.size !== 1 || await version() !== 1) throw new Error("late upgrade")
  // The competing upgrade must reread the sender and include both views.
  await Promise.all([b, c].map(peer => commitPins(source, { add: [a, peer], drop: [] })))
  const all = (await readSlot(slot))!
  if (all.live.size !== 3 || all.generation !== source.generation) throw new Error("lost update")
  if (await storage.getPin(slot).then(() => true, () => false)) throw new Error("legacy reader opened v2")
  await rejected(commitPins({ ...source, generation: b64u(random(16)) }, { add: [a], drop: [c.hostKey] }), "stale")
  await rejected(commitPins({ ...source, device: { ...device!, publicKey: new Uint8Array(65) } }, { add: [a], drop: [] }), "stale")
  await commitPins({ ...source, hostKey: b.hostKey }, { add: [b], drop: [a.hostKey] })
  await rejected(commitPins(source, { add: [a], drop: [c.hostKey] }), "stale")
  await rejected(confirmPin(slot, a.hostKey), "pin-mismatch")
  return { version: await version(), issuer: device!.id }
}

const rows = async (): Promise<(DeviceRecord & { issuer: string })[]> =>
  run(["devices"], "readonly", tx => request(tx.objectStore("devices").getAll()), {})

export const reloadPins = async () => {
  const after = (await readSlot(slot))!
  const [active] = await rows()
  if (!active || !after.dropped.has(active.issuer) || after.live.size !== 2) throw new Error("lost pins or issuer")
  const self = [...after.live.values()][0]!
  const device = await newKey()
  const attemptId = b64u(random(16))
  const pending = {
    ...device, attemptId, state: "pending", name: "replacement", origin, createdAt: Date.now(),
    issuer: hostId(self.hostKey), predecessor: { id: active.id, publicKey: active.publicKey },
  }
  await run(["devices"], "readwrite", tx => request(tx.objectStore("devices").put(pending)), {})
  const source = { slot, origin, generation: after.generation, hostKey: self.hostKey, device, attemptId }
  const view = { add: [{ ...self, runnerId: self.runnerId! }], drop: [generateHostKey().publicKey] }
  await rejected(commitPins({ ...source, attemptId: "superseded" }, view), "stale")
  await rejected(commitPins(source, { ...view, add: [{ ...self, runnerId: uuid(9) }] }), "protocol")
  if ((await rows()).length !== 2 || (await readSlot(slot))!.dropped.size !== 1) throw new Error("partial promotion")
  await commitPins(source, view)
  await rejected(commitPins(source, view), "stale")
  const current = await rows()
  if (current.length !== 1 || current[0]?.id !== device.id || current[0].state !== "active") throw new Error("promotion")
  const pins = (await readSlot(slot))!
  const corrupt = structuredClone(pins)
  corrupt.live.delete(hostId(self.hostKey))
  corrupt.live.set(active.issuer, self)
  await run(["pins"], "readwrite", tx => request(tx.objectStore("pins").put(corrupt)), {})
  await rejected(readSlot(slot), "storage")
  return { id: active.id, key: active, dropped: pins.dropped.size }
}
