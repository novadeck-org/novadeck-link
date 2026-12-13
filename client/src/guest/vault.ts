// SPDX-License-Identifier: GPL-3.0-or-later
// One guest is bound to a single host key and the generation it opened.
// All checks and writes below run under the same pins + devices write lock.
import { b64u, equal, fromB64u, own, random } from "../bytes.ts"
import { hostId, validHostKey } from "../pins.ts"
import { LinkError } from "./error.ts"
import {
  confirmPin, invalidate, matches, onPinsChanged, PinError, provisional, read, save, signOutState, transaction,
  type DeviceRow, type Identity, type SlotPins,
} from "./pin-store.ts"
import { request, type DeviceRecord } from "./store.ts"

const fresh = () => b64u(random(16))
type Rows = { active?: DeviceRow; pending?: DeviceRow }
type Snapshot = Rows & { pins: SlotPins }
const stale = (): never => { throw new PinError("stale") }
const identity = ({ id, publicKey }: Identity) => ({ id, publicKey })
export const checked = async <T>(operation: Promise<T>): Promise<T> => {
  try {
    return await operation
  } catch (error) {
    if (!(error instanceof PinError)) throw error
    throw new LinkError(error.kind === "stale" ? "pin-mismatch" : error.kind)
  }
}

const rows = async (tx: IDBTransaction, origin: string, pins: SlotPins): Promise<Rows> => {
  const store = tx.objectStore("devices")
  const all: DeviceRow[] = await request(store.index("origin").getAll(origin))
  const result: Rows = {}
  for (const row of all) {
    if ((row.state !== "active" && row.state !== "pending") || result[row.state] || !row.issuer ||
        !matches(row, row)) throw new PinError("storage")
    result[row.state] = row
    if ((!pins.live.has(row.issuer) && !pins.dropped.has(row.issuer)) ||
        (row.state === "pending" && (typeof row.attemptId !== "string" || fromB64u(row.attemptId)?.length !== 16 ||
         (row.sent !== undefined && typeof row.sent !== "boolean")))) throw new PinError("storage")
  }
  return result
}

const lock = "novadeck-link:sign-out"

// Reread under the lock. A different tab may already have cleared the fence.
const finish = (slot: string, origin: string, generation: string, uncertain: boolean, recovering = false) => checked(transaction(async tx => {
  const pins = await read(tx, slot, true)
  const fence = pins?.signingOut
  if (recovering && (!fence || generation !== pins?.generation)) return pins ? { pins, ...await rows(tx, origin, pins) } : undefined
  if (!pins || !fence || generation !== pins.generation) return stale()
  const held = await rows(tx, origin, pins)
  const attemptId = held.pending?.attemptId
  for (const state of ["pending", "active"] as const) {
    const captured = fence[state]
    const row = held[state]
    if (!row) continue
    if (!captured || !matches(row, captured)) return stale()
    await request(tx.objectStore("devices").delete(row.id))
    delete held[state]
  }
  delete pins.signingOut
  if (uncertain) (pins.warnings ??= []).push(attemptId ?? fresh())
  await save(tx, pins)
  return { pins, ...held }
}))

export const snapshot = async (slot: string, origin: string): Promise<Snapshot | undefined> => {
  const state = await checked(transaction(async tx => {
    const pins = await read(tx, slot, true)
    return pins ? { pins, ...await rows(tx, origin, pins) } : undefined
  }))
  if (!state?.pins.signingOut) return state
  // Only an abandoned fence may be recovered. The lock is released on a crash.
  return navigator.locks.request(lock, { ifAvailable: true }, async held => {
    if (!held) throw new LinkError("unresolved")
    const cleared = await finish(slot, origin, state.pins.generation, true, true)
    invalidate()
    return cleared
  })
}

/** On a single-origin relay, stored() also answers for an unpinned
 * replacement slot. No device from another slot may be used for a proof. */
export const otherDevice = (origin: string) => checked(transaction(async tx => {
  const devices: DeviceRow[] = await request(tx.objectStore("devices").index("origin").getAll(origin))
  return devices.find(row => row.state === "active") ?? devices[0]
}))

export const selectPin = (state: Snapshot | undefined, candidate: Uint8Array | null) => {
  const pins = state?.pins
  if (candidate && !validHostKey(candidate)) throw new LinkError("bad-link")
  if (!pins) {
    if (!candidate) throw new LinkError("unpaired")
    return own(candidate)
  }
  const id = candidate ? hostId(candidate) : pins.lastHostId ?? pins.live.keys().next().value!
  const pin = pins.live.get(id)
  if (candidate && pins.dropped.has(id)) throw Object.assign(new LinkError("pin-mismatch"), { removed: true })
  if (!pin && candidate && provisional(pins) && !state?.active && !state?.pending) return own(candidate)
  if (!pin || (candidate && !equal(candidate, pin.hostKey))) throw new LinkError("pin-mismatch")
  return own(pin.hostKey)
}

const same = (current: DeviceRow | undefined, captured: DeviceRow) =>
  current && matches(current, captured) && current.attemptId === captured.attemptId && current.issuer === captured.issuer

export class Vault {
  readonly slot: string
  readonly origin: string
  readonly key: Uint8Array
  readonly id: string
  #generation: string | undefined
  #signingOut = false
  #replacing: string | undefined

  constructor(slot: string, origin: string, key: Uint8Array, pins?: SlotPins) {
    this.slot = slot
    this.origin = origin
    this.key = own(key)
    this.id = hostId(key)
    this.#generation = pins?.generation
    if (pins && !pins.live.has(this.id)) this.#replacing = pins.generation
  }

  get generation() { return this.#generation }

  get pinned() { return this.#generation !== undefined && !this.#replacing }

  get signingOut() { return this.#signingOut }

  async remember() {
    await this.#with(async (tx, { pins }) => {
      if (pins.lastHostId !== this.id) {
        pins.lastHostId = this.id
        await save(tx, pins)
      }
    })
  }

  async confirm(): Promise<void> {
    if (this.pinned) return
    const pins = await checked(confirmPin(this.slot, this.key, this.#replacing))
    if (this.pinned && pins.generation !== this.#generation) throw new LinkError("pin-mismatch")
    this.#generation = pins.generation
    this.#replacing = undefined
  }

  #with<T>(operation: (tx: IDBTransaction, state: Snapshot) => Promise<T> | T): Promise<T> {
    const generation = this.#generation
    return checked(transaction(async tx => {
      const pins = await read(tx, this.slot, this.#signingOut)
      const pin = pins?.live.get(this.id)
      if (!pins || !pin || generation !== pins.generation || !!pins.signingOut !== this.#signingOut || !equal(pin.hostKey, this.key)) return stale()
      return operation(tx, { pins, ...await rows(tx, this.origin, pins) })
    }))
  }

  async records(): Promise<Rows> {
    if (!this.pinned) return {}
    return this.#with((_tx, { active, pending }) => ({ ...(active && { active }), ...(pending && { pending }) }))
  }

  /** Dispatch synchronously inside the final check. No transaction waits on
   * WebCrypto or a network reply. A dropping writer cannot interleave. */
  async check(device?: DeviceRow, dispatch?: () => void, replacing?: DeviceRow, offered?: string[]): Promise<void> {
    if (!this.pinned) {
      if (device) throw new LinkError("unpaired")
      const state = await snapshot(this.slot, this.origin)
      if (this.#generation !== state?.pins.generation) throw new LinkError("pin-mismatch")
      selectPin(state, this.key)
      dispatch?.()
      return
    }
    await this.#with((_tx, state) => {
      if (device && (!same(state[device.state], device) || (device.state === "pending" && device.issuer !== this.id))) stale()
      if (replacing && !same(state.active, replacing)) stale()
      if (offered?.some(id => !state.pins.live.has(id))) stale()
      dispatch?.()
    })
  }

  watch(check: () => void): () => void {
    const stop = onPinsChanged(check)
    globalThis.addEventListener("pageshow", check)
    document.addEventListener("visibilitychange", check)
    return () => {
      stop()
      globalThis.removeEventListener("pageshow", check)
      document.removeEventListener("visibilitychange", check)
    }
  }

  async reserve(record: DeviceRecord, old?: DeviceRow): Promise<DeviceRow> {
    const pending = await this.#with(async (tx, state) => {
      if (state.pending || (old ? !same(state.active, old) : state.active)) return stale()
      const row = { ...record, issuer: this.id, attemptId: fresh(), sent: false, ...(old && { predecessor: identity(old) }) }
      await request(tx.objectStore("devices").add(row))
      return row
    })
    invalidate()
    return pending
  }

  async markSent(record: DeviceRow): Promise<void> {
    await this.#with(async (tx, { pending }) => {
      if (!pending || !same(pending, record) || pending.issuer !== this.id) return stale()
      await request(tx.objectStore("devices").put({ ...pending, sent: true, retried: pending.sent !== false }))
    })
  }

  /** The caller captures this handle before asking for confirmation. A
   * concurrent promotion, reset, sign-out or different attempt wins. */
  abandon(record: DeviceRow) {
    const generation = this.#generation
    let used = false
    return async (): Promise<"changed" | "unconfirmed"> => {
      if (used) return "changed"
      used = true
      const changed = await checked(transaction(async tx => {
        const pins = await read(tx, this.slot, true)
        if (!pins || pins.signingOut || pins.generation !== generation) return false
        const { pending } = await rows(tx, this.origin, pins)
        if (!pending?.attemptId || !same(pending, record)) return false
        pins.generation = fresh()
        ;(pins.warnings ??= []).push(pending.attemptId)
        await request(tx.objectStore("devices").delete(pending.id))
        await save(tx, pins)
        return true
      }))
      if (!changed) return "changed"
      invalidate()
      return "unconfirmed"
    }
  }

  async remove(record: DeviceRow, reason: "revoked" | "unknown" | "redemption" = "revoked"): Promise<boolean> {
    if (this.#signingOut) return false
    const empty = await this.#with(async (tx, state) => {
      const current = state[record.state]
      if (!current || !same(current, record)) return stale()
      if (current.state === "pending") {
        if (current.issuer !== this.id) return "unresolved"
        // A second tab may have sent the same key while this answer was
        // in flight. Its redemption could still commit after this refusal.
        if ((reason === "unknown" && current.sent !== false) ||
            (reason === "redemption" && current.retried)) return "unresolved"
      }
      await request(tx.objectStore("devices").delete(record.id))
      // Retiring the native view removes the entire origin, including any
      // earlier slot left by a rebind. Check after deletion under this lock.
      return current.state === "active" && await signOutState(tx, this.slot) === "empty"
    })
    if (empty === "unresolved") throw new LinkError(empty)
    invalidate()
    return empty
  }

  async signOut(revoke: (vault: Vault, row: DeviceRow) => Promise<boolean>): Promise<boolean> {
    if (!this.#generation) return false
    return navigator.locks.request(lock, async () => {
      const generation = fresh()
      const { pins, active, pending } = await this.#with(async (tx, { pins, active, pending }) => {
        pins.generation = generation
        pins.signingOut = {
          generation, ...(active && { active: identity(active) }), ...(pending && { pending: identity(pending) }),
        }
        await save(tx, pins)
        return { pins, active, pending }
      })
      invalidate()
      let told = !!active || !!pending
      for (const record of [pending, active]) {
        if (!record || (record.state === "pending" && record.sent === false)) continue
        const key = pins.live.get(record.issuer!)?.hostKey ?? (record.state === "active" ? this.key : undefined)
        if (!key) { told = false; continue }
        const owner = new Vault(this.slot, this.origin, key, pins)
        owner.#signingOut = true
        if (!await revoke(owner, record).catch(() => false)) told = false
      }
      await finish(this.slot, this.origin, generation, !told && !!(active || pending))
      invalidate()
      return told
    })
  }

  async forget(onlyIfUnpaired = false): Promise<void> {
    if (this.#generation === undefined) return
    await this.#with(async (tx, { pins, active, pending }) => {
      // Sign-out removes devices, never the history of machines admitted or removed.
      if (onlyIfUnpaired && (!provisional(pins) || pins.warnings?.length ||
          await request(tx.objectStore("devices").count()))) return stale()
      for (const row of [active, pending]) if (row) await request(tx.objectStore("devices").delete(row.id))
      await request(tx.objectStore("pins").delete(this.slot))
    })
    invalidate()
  }
}
