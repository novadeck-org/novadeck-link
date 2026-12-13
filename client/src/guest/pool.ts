// SPDX-License-Identifier: GPL-3.0-or-later
import { fromB64u, own } from "../bytes.ts"
import { serializeOrigin } from "../negotiate.ts"
import { discover } from "./discover.ts"
import {
  GuestImpl, LinkError, decodeHostKey, type BootstrapSession, type Build,
  type Guest, type GuestOptions, type Prepared, type PreparedImpl, type Waits, type WireConnection, type WireChannel,
} from "./engine.ts"
import { acknowledgeAttempt, machineName, onPinsChanged, type SlotPins } from "./pin-store.ts"
import { checked, selectPin, snapshot, Vault } from "./vault.ts"

type Target = Waits & { readonly hostId?: string }
type Selected = { readonly hostId: string; readonly relay: "r1" | "r2" }
export type PoolPrepared = Prepared & Selected
export type PoolSession = BootstrapSession & Selected
export type PoolBuild = Build & Selected
export type PoolWire = WireConnection & Selected & {
  acceptWire(answer: { channel: WireChannel; deviceId: string; runnerId: string; name?: string }): Promise<void>
}
export type Options = Omit<GuestOptions, "clock" | "webSocket" | "pace">
type BuildOptions = NonNullable<Parameters<Guest["fetchBuild"]>[0]> & Target
type Host = { readonly name?: string; readonly hostId: string; readonly runnerId: string | null }
type Call = Target & { readonly prepared?: PoolPrepared }

export interface PoolGuest extends Pick<Guest, "slot" | "origin" | "pinned" | "signIn" | "device" | "settle" | "signOut" | "forget"> {
  hosts(): Promise<readonly Host[]>
  onHostsChanged(listener: () => void): () => void
  pendingAttempt(): Promise<null | { abandon(): Promise<"unconfirmed" | "changed"> }>
  warning(): Promise<null | { acknowledge(): Promise<boolean> }>
  prepare(options?: Target): Promise<PoolPrepared>
  connect(options?: Call): Promise<PoolWire>
  bootstrap(options?: Call): Promise<PoolSession>
  fetchBuild(options?: BuildOptions): Promise<PoolBuild>
}

// A handle presented to the wrong guest is still consumed and released.
const sockets = new WeakMap<Prepared, PreparedImpl>()

export const openGuest = async (options: Options): Promise<PoolGuest> => {
  const origin = serializeOrigin(options.origin ?? globalThis.location?.origin ?? "")
  if (!origin) throw new LinkError("bad-link")
  const { slot } = options
  const initial = await snapshot(slot, origin)
  const candidate = options.hostKey === undefined ? null : decodeHostKey(options.hostKey)
  const key = selectPin(initial, candidate)
  const issuer = new Vault(slot, origin, key, initial?.pins)
  const engines = new Map<string, GuestImpl>()
  const engine = (vault: Vault) => {
    const cached = engines.get(vault.id)
    if (cached) return cached
    const guest = new GuestImpl(options, origin, vault, own(vault.key), vault.pinned)
    engines.set(vault.id, guest)
    return guest
  }
  const first = engine(issuer)
  const state = async () => {
    const current = await snapshot(slot, origin)
    if (issuer.generation !== current?.pins.generation) throw new LinkError("pin-mismatch")
    return current
  }
  const forHost = (pins: SlotPins, id: string) => {
    const item = pins.live.get(id)
    if (!item) throw new LinkError("pin-mismatch")
    return engine(new Vault(slot, origin, item.hostKey, pins))
  }
  const local = async (settling = false) => {
    const current = await state()
    if (!current) return first
    const { pending, pins } = current
    if (settling && pending) {
      if (!pending.issuer || !pins.live.has(pending.issuer)) throw new LinkError("unresolved")
      return forHost(pins, pending.issuer)
    }
    return forHost(pins, pins.live.keys().next().value!)
  }
  let preferred: string | undefined
  const attempt = async <T extends object>(options: Call, execute: (guest: GuestImpl, prepared: PreparedImpl) => Promise<T>): Promise<T & Selected> => {
    const { prepared, hostId: id } = options
    const invalid = id !== undefined && (typeof id !== "string" || id.length !== 43 || fromB64u(id)?.length !== 32)
    const use = async (ready: PreparedImpl) => {
      const result = await execute(ready.owner, ready)
      return Object.assign(result, { hostId: ready.owner.id, relay: ready.route.protocol })
    }
    if (prepared) {
      const ready = sockets.get(prepared)
      sockets.delete(prepared)
      if (!ready || invalid || engines.get(ready.owner.id) !== ready.owner || (id !== undefined && ready.owner.id !== id)) {
        ready?.abort()
        throw new LinkError(invalid ? "bad-link" : "protocol")
      }
      try { return await use(ready) }
      catch (error) { ready.abort(); throw error }
    }
    if (invalid) throw new LinkError("bad-link")
    const current = await state()
    if (!current) throw new LinkError("unpaired")
    const { pins } = current
    const order = [...pins.live.keys()].sort()
    const top = preferred ?? pins.lastHostId
    if (top && pins.live.has(top)) order.unshift(...order.splice(order.indexOf(top), 1))
    let groups = [id !== undefined ? [forHost(pins, id)] : order.map(each => forHost(pins, each))]
    for (;;) {
      const route = await discover(origin, slot, options.signal)
      const offered = groups.shift()!
      const rest = offered.splice(route.maxHosts)
      if (rest.length) groups.unshift(rest)
      let ready: PreparedImpl | undefined
      try {
        ready = await offered[0]!.dial(route, options, id === undefined ? offered : undefined)
        return await use(ready)
      } catch (error) {
        ready?.abort()
        if (id !== undefined || options.signal?.aborted || !(error instanceof LinkError) ||
            (offered.length === 1 && !groups.length)) throw error
        const { remaining } = await import("./failover.ts").catch(() => { throw error })
        groups = remaining(error, route.protocol, offered, ready?.owner, groups)
        if (!groups.length) throw error
      }
    }
  }

  return {
    slot, origin, get pinned() { return first.pinned },
    async hosts() {
      const pins = (await state())?.pins
      return pins ? [...pins.live.keys()].sort().map(hostId => {
        const { runnerId, name } = pins.live.get(hostId)!
        return { hostId, runnerId, ...(runnerId && machineName(name) && { name }) }
      }) : []
    },
    onHostsChanged: listener => onPinsChanged(listener),
    async pendingAttempt() {
      const pending = (await state())?.pending
      return pending ? { abandon: issuer.abandon(pending) } : null
    },
    async warning() {
      const pins = (await state())?.pins
      const id = pins?.warnings?.[0]
      if (!pins || !id) return null
      return { acknowledge: () => checked(acknowledgeAttempt(slot, pins.generation, id)) }
    },
    async signIn(args) {
      if (!candidate) throw new LinkError("bad-link")
      const pending = (await state())?.pending
      if (pending && pending.issuer !== issuer.id) throw new LinkError("unresolved")
      const result = await first.signIn(args)
      if (result.ok) preferred = issuer.id
      return result
    },
    async settle(args) {
      try { return await (await local(true)).settle(args) }
      catch (error) {
        if (error instanceof LinkError) return { outcome: "error", kind: error.kind }
        throw error
      }
    },
    async signOut(args) { return (await local()).signOut(args) },
    async forget(options) { return (await local()).forget(options) },
    async device() { return (await local()).device() },
    prepare(args = {}) {
      return attempt(args, async (_host, ready) => {
        const handle = { abort: ready.abort }
        sockets.set(handle, ready)
        return handle
      })
    },
    async connect(args = {}) {
      return await attempt(args, (host, prepared) => host.connect({ ...args, prepared })) as PoolWire
    },
    bootstrap(args = {}) {
      return attempt(args, (host, prepared) => host.bootstrap({ ...args, prepared }))
    },
    async fetchBuild(args = {}) {
      let refusal: { cause: unknown; error: LinkError } | undefined
      try {
        const result = await attempt(args, (host, prepared) => host.fetchBuild({
          ...args, prepared,
          ...(args.onManifest && { async onManifest(envelope) {
            try { await args.onManifest!(envelope) }
            catch (cause) {
              refusal = { cause, error: new LinkError("protocol") }
              throw refusal.error
            }
          } }),
        }))
        preferred = result.hostId
        return result
      } catch (error) {
        if (refusal && error === refusal.error) throw refusal.cause
        throw error
      }
    },
  }
}
