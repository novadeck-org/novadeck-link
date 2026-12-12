// SPDX-License-Identifier: GPL-3.0-or-later
// Dormant until the dual-reader guest ships. Only accept authenticated views
// after bootstrap or wire admission. The relay never supplies a storage key.
import { b64u, equal, fromB64u, own, random } from "../bytes.ts"
import { hostId, isRunnerId, maxDropped, maxLive, validHostKey, validPins, type PinSet } from "../pins.ts"
import { deviceIdOf } from "../proofs.ts"
import { request, run, type DeviceRecord, type PinRecord } from "./store.ts"

type Live = { hostKey: Uint8Array; runnerId: string | null; pinnedAt: number }
type LastAttempt = { readonly attemptId: string; readonly outcome: "denied" | "unconfirmed" }
export type SlotPins = {
  slot: string
  generation: string
  live: Map<string, Live>
  dropped: Set<string>
  lastHostId?: string
  lastAttempt?: LastAttempt
}
type Singleton = PinRecord & { generation?: string; runnerId?: string; lastAttempt?: LastAttempt }
type Identity = Pick<DeviceRecord, "id" | "publicKey">
type Device = DeviceRecord & { issuer?: string; attemptId?: string; predecessor?: Identity }
export type PinSource = {
  readonly slot: string
  readonly origin: string
  readonly generation: string
  readonly hostKey: Uint8Array
  readonly device: Identity
  /** Present only for the first successful bind of this pending attempt. */
  readonly attemptId?: string
}

export class PinError extends Error {
  readonly kind: "protocol" | "pin-mismatch" | "storage" | "stale"
  constructor(kind: PinError["kind"]) {
    super(kind)
    this.kind = kind
  }
}

const canonical = (id: string, length: number) =>
  typeof id === "string" && id.length === Math.ceil(length * 4 / 3) && fromB64u(id)?.length === length

const singleton = ({ slot, hostKey, pinnedAt, runnerId, generation = b64u(random(16)), lastAttempt }: Singleton): SlotPins => ({
  slot, generation, live: new Map([[hostId(hostKey), { hostKey, pinnedAt, runnerId: runnerId ?? null }]]), dropped: new Set(),
  ...(lastAttempt !== undefined && { lastAttempt }),
})

const validate = (pins: SlotPins, slot: string): SlotPins => {
  const { live, dropped, generation } = pins
  if (pins.slot !== slot || !canonical(generation, 16) || !(live instanceof Map) || !(dropped instanceof Set) ||
      !live.size || live.size > maxLive || dropped.size > maxDropped) throw new PinError("storage")
  const runners = new Set<string>()
  for (const [id, { hostKey, pinnedAt, runnerId }] of live) {
    if (!validHostKey(hostKey) || hostId(hostKey) !== id || dropped.has(id) ||
        !Number.isSafeInteger(pinnedAt) || pinnedAt < 0) throw new PinError("storage")
    if (runnerId === null && live.size === 1 && !dropped.size) continue
    if (!isRunnerId(runnerId) || runners.has(runnerId)) throw new PinError("storage")
    runners.add(runnerId)
  }
  for (const id of dropped) if (!canonical(id, 32)) throw new PinError("storage")
  if (pins.lastHostId !== undefined && !live.has(pins.lastHostId)) throw new PinError("storage")
  const attempt = pins.lastAttempt
  if (attempt !== undefined && (!attempt || Object.keys(attempt).length !== 2 ||
      !canonical(attempt.attemptId, 16) || (attempt.outcome !== "denied" && attempt.outcome !== "unconfirmed"))) {
    throw new PinError("storage")
  }
  return pins
}

/** Compute the entire union on copies. Omission has no effect, even at capacity. */
export const mergePins = (old: SlotPins, sender: Uint8Array, view: PinSet, now: number): SlotPins => {
  const peer = old.live.get(hostId(sender))
  if (!peer || !equal(peer.hostKey, sender)) throw new PinError("stale")
  if (!validPins(view) || !equal(view.add[0]!.hostKey, sender)) throw new PinError("protocol")
  const live = new Map(old.live)
  const dropped = new Set(old.dropped)
  for (const key of view.drop) {
    const id = hostId(key)
    live.delete(id)
    dropped.add(id)
  }
  const runners = new Map<string, string>()
  for (const [id, pin] of live) if (pin.runnerId !== null) runners.set(pin.runnerId, id)
  for (const { hostKey, runnerId } of view.add) {
    const id = hostId(hostKey)
    if (dropped.has(id)) continue
    const prior = live.get(id)
    if ((prior && (!equal(prior.hostKey, hostKey) || (prior.runnerId !== null && prior.runnerId !== runnerId))) ||
        (runners.has(runnerId) && runners.get(runnerId) !== id)) throw new PinError("protocol")
    runners.set(runnerId, id)
    live.set(id, { hostKey: own(hostKey), runnerId, pinnedAt: prior?.pinnedAt ?? now })
  }
  if (live.size > maxLive || dropped.size > maxDropped) throw new PinError("protocol")
  const result = { ...old, live, dropped }
  if (result.lastHostId && !live.has(result.lastHostId)) delete result.lastHostId
  return result
}

const save = async (tx: IDBTransaction, pins: SlotPins) => {
  const store = tx.objectStore("pins")
  if (tx.db.version === 2) return request(store.put(pins))
  if (pins.live.size !== 1 || pins.dropped.size) throw new PinError("storage")
  const { hostKey, runnerId, pinnedAt } = pins.live.values().next().value!
  const { slot, generation, lastAttempt } = pins
  return request(store.put({ slot, generation, hostKey, pinnedAt, ...(runnerId && { runnerId }), ...(lastAttempt && { lastAttempt }) }))
}

const read = async (tx: IDBTransaction, slot: string): Promise<SlotPins | undefined> => {
  const row = await request(tx.objectStore("pins").get(slot))
  if (tx.db.version !== 1 && tx.db.version !== 2) throw new PinError("storage")
  if (row === undefined) return undefined
  if (row.signingOut !== undefined) throw new PinError("stale")
  if (tx.db.version === 2) return validate(row, slot)
  if ("live" in row || "dropped" in row) throw new PinError("storage")
  const pins = validate(singleton(row), slot)
  if (row.generation === undefined) await save(tx, pins)
  return pins
}

// An upgrade commits only a change of representation. Reopen the operation
// against the new rows before accepting any additional trust.
const upgrade = (tx: IDBTransaction) => {
  const req = tx.objectStore("pins").openCursor()
  req.onsuccess = () => {
    const cursor = req.result
    if (!cursor) return
    try {
      const row = cursor.value
      if ("live" in row || "dropped" in row || row.signingOut !== undefined) throw new PinError("storage")
      cursor.update(validate(singleton(row), String(cursor.key)))
      cursor.continue()
    } catch {
      tx.abort()
    }
  }
}

const transaction = async <T>(body: (tx: IDBTransaction) => Promise<T>, migrate = false): Promise<T> => {
  try {
    return await run(["pins", "devices"], "readwrite", body, migrate ? { version: 2, upgrade } : {})
  } catch (error) {
    if (error instanceof PinError) throw error
    throw new PinError("storage")
  }
}

export const readSlot = (slot: string) => transaction((tx) => read(tx, slot))

// Each observer owns its channel, so a change reaches this tab too. A message
// is only a cue to reread. Never use its contents as a pin or an identity.
const changes = "novadeck-link:pins"
export const onPinsChanged = (reread: () => void): (() => void) => {
  const channel = new BroadcastChannel(changes)
  channel.onmessage = reread
  return () => channel.close()
}

const invalidate = () => {
  const channel = new BroadcastChannel(changes)
  channel.postMessage(null)
  channel.close()
}

/** A stale acknowledgement must not dismiss a later warning in another tab. */
export const acknowledgeAttempt = async (slot: string, generation: string, attemptId: string): Promise<boolean> => {
  const cleared = await transaction(async (tx) => {
    const pins = await read(tx, slot)
    if (!pins || pins.generation !== generation || pins.lastAttempt?.attemptId !== attemptId) return false
    delete pins.lastAttempt
    await save(tx, pins)
    return true
  })
  if (cleared) invalidate()
  return cleared
}

/** First contact, after Noise. Racing links may only confirm a live key. */
export const confirmPin = (slot: string, key: Uint8Array): Promise<SlotPins> => {
  const hostKey = own(key)
  return transaction(async (tx) => {
    const prior = await read(tx, slot)
    if (!validHostKey(hostKey)) throw new PinError("pin-mismatch")
    if (prior) {
      const current = prior.live.get(hostId(hostKey))
      if (!current || !equal(current.hostKey, hostKey)) throw new PinError("pin-mismatch")
      return { pins: prior, changed: false }
    }
    const pins = singleton({ slot, hostKey, pinnedAt: Date.now() })
    await save(tx, pins)
    return { pins, changed: true }
  }).then(({ pins, changed }) => {
    if (changed) invalidate()
    return pins
  })
}

const matches = (current: Device, captured: Identity) =>
  current.id === captured.id && deviceIdOf(current.publicKey) === captured.id && equal(current.publicKey, captured.publicKey)

/** Recheck the proof's exact device under the same lock as the pin union.
 * A successful pending attempt promotes its key in this commit too. */
export const commitPins = async (source: PinSource, view: PinSet): Promise<SlotPins> => {
  const { slot, origin, generation, device, hostKey, attemptId } = structuredClone(source)
  const snapshot = structuredClone(view)
  const apply = async (tx: IDBTransaction) => {
    const old = await read(tx, slot)
    if (!old || old.generation !== generation) throw new PinError("stale")
    const store = tx.objectStore("devices")
    const devices: Device[] = await request(store.index("origin").getAll(origin))
    const active = devices.find((d) => d.state === "active")
    const pending = devices.find((d) => d.state === "pending")
    if (devices.some((d) => d !== active && d !== pending)) throw new PinError("storage")
    if (attemptId === undefined) {
      if (!active || !matches(active, device)) throw new PinError("stale")
    } else {
      if (!pending || !matches(pending, device) || pending.attemptId !== attemptId ||
          pending.issuer !== hostId(hostKey)) throw new PinError("stale")
      if (active && (!pending.predecessor || !matches(active, pending.predecessor))) throw new PinError("stale")
    }
    const pins = mergePins(old, hostKey, snapshot, Date.now())
    if (tx.db.version === 1 && (pins.live.size > 1 || pins.dropped.size)) return null
    for (const row of devices) {
      if (row.issuer !== undefined) {
        if (!old.live.has(row.issuer) && !old.dropped.has(row.issuer)) throw new PinError("storage")
        continue
      }
      if (old.live.size !== 1 || old.dropped.size || await request(tx.objectStore("pins").count()) !== 1) {
        throw new PinError("storage")
      }
      await request(store.put({ ...row, issuer: hostId(hostKey) }))
    }
    if (attemptId !== undefined && pending) {
      if (active) await request(store.delete(active.id))
      const { id, name, createdAt, publicKey, privateKey, issuer } = pending
      await request(store.put({ id, origin, name, createdAt, publicKey, privateKey, issuer, state: "active" }))
    }
    await save(tx, pins)
    const changed = attemptId !== undefined || pins.dropped.size !== old.dropped.size ||
      pins.live.size !== old.live.size || [...pins.live].some(([id, pin]) => old.live.get(id)?.runnerId !== pin.runnerId)
    return { pins, changed }
  }
  const result = await transaction(apply) ?? await transaction(apply, true)
  if (!result) throw new PinError("storage")
  if (result.changed) invalidate()
  return result.pins
}
