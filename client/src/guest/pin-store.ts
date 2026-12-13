// SPDX-License-Identifier: GPL-3.0-or-later
// The phone stores only authenticated views
// after bootstrap or wire admission. The relay never supplies a storage key.
import { b64u, equal, fromB64u, own, random } from "../bytes.ts"
import { hostId, isRunnerId, maxDropped, maxLive, validHostKey, validPins, type PinSet } from "../pins.ts"
import { deviceIdOf } from "../proofs.ts"
import { request, run, type DeviceRecord } from "./store.ts"

// Display only. Never let a label affect admission or target selection.
export const machineName = (name: unknown): name is string =>
  typeof name === "string" && name.length <= 64 && !!name.trim() && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)

type Live = { name?: string; hostKey: Uint8Array; runnerId: string | null; pinnedAt: number }
type Fence = { generation: string; active?: Identity; pending?: Identity }
export type SlotPins = {
  slot: string
  generation: string
  live: Map<string, Live>
  dropped: Set<string>
  lastHostId?: string
  warnings?: string[]
  signingOut?: Fence
}
export type Identity = Pick<DeviceRecord, "id" | "publicKey">
export type DeviceRow = DeviceRecord & { issuer?: string; attemptId?: string; predecessor?: Identity; sent?: boolean; retried?: boolean }
export type PinSource = {
  /** A wire admission supplies a validated name or null to clear a stale one.
   * Bootstrap and later pin updates leave the field absent. */
  readonly name?: string | null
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
  if (pins.signingOut !== undefined && pins.signingOut?.generation !== generation) throw new PinError("storage")
  const ids = pins.warnings
  if (ids !== undefined && (!Array.isArray(ids) || new Set(ids).size !== ids.length ||
      ids.some(id => !canonical(id, 16)))) throw new PinError("storage")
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
    live.set(id, { ...prior, hostKey: own(hostKey), runnerId, pinnedAt: prior?.pinnedAt ?? now })
  }
  if (live.size > maxLive || dropped.size > maxDropped) throw new PinError("protocol")
  const result = { ...old, live, dropped }
  if (result.lastHostId && !live.has(result.lastHostId)) delete result.lastHostId
  return result
}

export const save = async (tx: IDBTransaction, pins: SlotPins) => {
  await request(tx.objectStore("pins").put(pins))
}

export const read = async (tx: IDBTransaction, slot: string, allowFence = false): Promise<SlotPins | undefined> => {
  const row = await request(tx.objectStore("pins").get(slot))
  if (row === undefined) return undefined
  if (!allowFence && row.signingOut !== undefined) throw new PinError("stale")
  return validate(row, slot)
}

export const transaction = async <T>(body: (tx: IDBTransaction) => Promise<T>): Promise<T> => {
  try {
    return await run(["pins", "devices"], "readwrite", body)
  } catch (error) {
    if (error instanceof PinError) throw error
    throw new PinError("storage")
  }
}

/** The dedicated native view can replace an unfinished pairing without
 * a warning only when the entire origin has nothing left to resolve. */
export const signOutState = async (tx: IDBTransaction, slot: string) => {
  const count = await request(tx.objectStore("devices").count())
  const rows: SlotPins[] = await request(tx.objectStore("pins").getAll())
  if (rows.some(row => row.slot !== slot || validate(row, slot).warnings?.length || row.signingOut)) return "uncertain"
  return count ? "device" : "empty"
}

export const beforeSignOut = (slot: string) => transaction(tx => signOutState(tx, slot))

export const readSlot = (slot: string) => transaction((tx) => read(tx, slot))

// Each observer owns its channel, so a change reaches this tab too. A message
// is only a cue to reread. Never use its contents as a pin or an identity.
const changes = "novadeck-link:pins"
export const onPinsChanged = (reread: () => void): (() => void) => {
  const channel = new BroadcastChannel(changes)
  channel.onmessage = reread
  return () => channel.close()
}

export const invalidate = () => {
  const channel = new BroadcastChannel(changes)
  channel.postMessage(null)
  channel.close()
}

/** A stale acknowledgement must not dismiss a later warning in another tab. */
export const acknowledgeAttempt = async (slot: string, generation: string, attemptId: string): Promise<boolean> => {
  const cleared = await transaction(async (tx) => {
    const pins = await read(tx, slot)
    if (!pins || pins.generation !== generation || pins.warnings?.[0] !== attemptId) return false
    pins.warnings.shift()
    await save(tx, pins)
    return true
  })
  if (cleared) invalidate()
  return cleared
}

export const provisional = (pins: SlotPins) =>
  pins.live.size === 1 && pins.live.values().next().value!.runnerId === null && !pins.dropped.size

/** After Noise, replace only the unadmitted generation this link opened against. */
export const confirmPin = (slot: string, key: Uint8Array, replace?: string): Promise<SlotPins> => {
  const hostKey = own(key)
  return transaction(async (tx) => {
    const prior = await read(tx, slot)
    if (!validHostKey(hostKey)) throw new PinError("pin-mismatch")
    if (replace !== undefined) {
      if (!prior || prior.generation !== replace || !provisional(prior) ||
          await request(tx.objectStore("devices").count())) throw new PinError("stale")
    } else if (prior) {
      const current = prior.live.get(hostId(hostKey))
      if (!current || !equal(current.hostKey, hostKey)) throw new PinError("pin-mismatch")
      return { pins: prior, changed: false }
    }
    const pins: SlotPins = {
      slot, generation: b64u(random(16)), dropped: new Set(), ...(prior?.warnings && { warnings: prior.warnings }),
      live: new Map([[hostId(hostKey), { hostKey, runnerId: null, pinnedAt: Date.now() }]]),
    }
    await save(tx, pins)
    return { pins, changed: true }
  }).then(({ pins, changed }) => {
    if (changed) invalidate()
    return pins
  })
}

export const matches = (current: DeviceRow, captured: Identity) =>
  current.id === captured.id && deviceIdOf(current.publicKey) === captured.id && equal(current.publicKey, captured.publicKey)

/** Recheck the proof's exact device under the same lock as the pin union.
 * A successful pending attempt promotes its key in this commit too. */
export const commitPins = async (source: PinSource, view: PinSet, current = () => true): Promise<SlotPins> => {
  const { slot, origin, generation, device, hostKey, attemptId, name } = structuredClone(source)
  const snapshot = structuredClone(view)
  const apply = async (tx: IDBTransaction) => {
    const old = await read(tx, slot)
    if (!old || old.generation !== generation || !current()) throw new PinError("stale")
    const store = tx.objectStore("devices")
    const devices: DeviceRow[] = await request(store.index("origin").getAll(origin))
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
    // The accepted wire's own server identity is the only source of this label.
    // A pin update alone can neither supply a name nor transfer it to a new key.
    const self = pins.live.get(hostId(hostKey))!
    if (name === null) delete self.name
    else if (name !== undefined) self.name = name
    for (const row of devices) {
      if (!row.issuer || (!old.live.has(row.issuer) && !old.dropped.has(row.issuer))) throw new PinError("storage")
    }
    if (attemptId !== undefined && pending) {
      if (active) await request(store.delete(active.id))
      const { id, name, createdAt, publicKey, privateKey, issuer } = pending
      await request(store.put({ id, origin, name, createdAt, publicKey, privateKey, issuer, state: "active" }))
    }
    await save(tx, pins)
    if (!current()) throw new PinError("stale")
    const changed = attemptId !== undefined || pins.dropped.size !== old.dropped.size ||
      pins.live.size !== old.live.size || [...pins.live].some(([id, pin]) => old.live.get(id)?.runnerId !== pin.runnerId || old.live.get(id)?.name !== pin.name)
    return { pins, changed }
  }
  const result = await transaction(apply)
  if (result.changed) invalidate()
  return result.pins
}
