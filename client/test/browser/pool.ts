// SPDX-License-Identifier: GPL-3.0-or-later
import { openGuest, deleteStorage, type WireConnection as PoolWire } from "../../src/guest/index.ts"
import { generateHostKey } from "../../src/host/index.ts"
import { hostId, type Pin } from "../../src/pins.ts"
import { snapshot, Vault } from "../../src/guest/vault.ts"
import { newKey } from "../raw.ts"
import { drive, origin, slot, world, type World } from "../fixture.ts"

const expect = async (result: Promise<unknown>, kind: string) => {
  try { await result } catch (error) {
    if (error instanceof Error && "kind" in error && error.kind === kind) return
    throw error
  }
  throw new Error("expected " + kind)
}

export async function pool() {
  await deleteStorage()
  const runnerId = crypto.randomUUID()
  let peer: Pin | undefined
  let dropped: Uint8Array[] = []
  const w: World = world({ pool: { runnerId, pins: () => ({
    add: [{ runnerId, hostKey: w.hostPublicKey }, ...peer ? [peer] : []], drop: dropped,
  }) } })
  const secondId = crypto.randomUUID()
  const other: World = world({ clock: w.clock, pool: { runnerId: secondId, pins: () => ({
    add: [{ runnerId: secondId, hostKey: other.hostPublicKey }], drop: [],
  }) } })
  const sequence: World[] = []
  const original = globalThis.fetch
  let protocols = ["r1", "r2"]
  let selector: string | null = null
  let maxHosts: number | undefined = 16
  let reads = 0
  globalThis.fetch = async (url, options) => {
    if (url !== origin + "/version" || options?.cache !== "no-store") throw new Error("discovery")
    reads++
    return Response.json({ relay: "novadeck-link", configured: true, drained: false, layout: "wildcard",
      channels: [2], protocols, maxHosts, ...w.relay.limits })
  }
  try {
    const opens: string[] = []
    const id = hostId(w.hostPublicKey)
    const webSocket = (url: string) => {
      const selected = sequence.shift() ?? w
      const selectedId = hostId(selected.hostPublicKey)
      const ws = selected.relay.guestSocket(url)
      const send = ws.send.bind(ws)
      const deliver = ws.deliver.bind(ws)
      ws.send = data => {
        if (typeof data === "string" && !data.startsWith("ack")) {
          opens.push(data)
          if (url.endsWith("/r2/guest")) {
            if (!data.startsWith("open ")) throw new Error("wrong protocol")
            if (!data.split(" ").includes(selectedId)) return ws.remoteClose(4000, "offline")
            return send("knock " + selectedId)
          }
        }
        send(data)
      }
      ws.deliver = data => deliver(data === "ready" && url.endsWith("/r2/guest") ? selector ?? "ready host=" + selectedId : data === "ready" ? "ready extra=1" : data)
      return ws
    }
    const options = { slot, origin, hostKey: w.hostPublicKey, clock: w.clock, webSocket }
    const guest = await openGuest(options)
    const run = <T>(p: Promise<T>) => drive(w.clock, p, 120_000, 10)
    if (guest.pinned || (await guest.hosts()).length) throw new Error("trusted candidate")
    w.runner.codes.add("initial")
    const result = await run(guest.signIn({ code: "initial", name: "test" }))
    if (!result.ok || opens[0] !== "open " + id || !guest.pinned || (await guest.hosts())[0]?.runnerId !== runnerId) throw new Error("sign-in")
    // Even before a second pin arrives, a channel 2 host may have stale
    // enrollment. Its local refusal is not an explicit revocation.
    w.runner.revoked.add(result.device.id)
    await expect(run(guest.bootstrap()), "host-refused")
    w.runner.revoked.delete(result.device.id)
    if ((await guest.device())?.id !== result.device.id) throw new Error("generic refusal removed a key")
    const prepared = await run(guest.prepare())
    if (prepared.hostId !== id || prepared.relay !== "r2" || opens.at(-1) !== "open any " + id) throw new Error("ready")
    const mismatch = await run(guest.prepare())
    await expect(guest.connect({ prepared: mismatch, hostId: hostId(other.hostPublicKey) }), "protocol")
    await expect(guest.connect({ prepared: mismatch }), "protocol")
    const bootstrap = await run(guest.bootstrap({ prepared }))
    bootstrap.close()
    await expect(guest.bootstrap({ prepared }), "protocol")
    await expect(guest.bootstrap({ hostId: "short" }), "bad-link")
    await expect(guest.bootstrap({ hostId: hostId(generateHostKey().publicKey) }), "pin-mismatch")
    for (selector of ["ready", "ready host=bogus", "ready host=" + id + " host=" + id, "ready host=" + hostId(generateHostKey().publicKey)]) {
      await expect(run(guest.prepare({ hostId: id })), "protocol")
    }
    selector = null
    maxHosts = undefined
    const before = opens.length
    await expect(run(guest.prepare()), "discovery")
    if (opens.length !== before) throw new Error("downgrade")
    protocols = ["r1"]
    const r1 = await run(guest.bootstrap())
    if (r1.relay !== "r1" || opens.at(-1) !== "knock " + id) throw new Error("legacy")
    r1.close()
    protocols = ["r2"]
    maxHosts = 16
    peer = { hostKey: other.hostPublicKey, runnerId: secondId }
    const wire = async () => {
      const c = await run(guest.connect({ hostId: id }))
      if (c.version !== 2 || c.hostId !== id) throw new Error("wire selection")
      const received = new Promise(resolve => c.channel.listen(resolve))
      c.channel.send(JSON.stringify({ token: c.token }))
      if (await run(received) !== '{"ok":true}') throw new Error("admission reply")
      return c
    }
    const answer = (c: PoolWire) => ({ channel: c.channel, deviceId: c.deviceId, runnerId })
    const wrong = await wire()
    await expect(wrong.acceptWire({ ...answer(wrong), runnerId: crypto.randomUUID() }), "protocol")
    const swapped = await wire()
    await expect(swapped.acceptWire(answer(wrong)), "protocol")
    const refused = await wire()
    refused.channel.close()
    await expect(refused.acceptWire(answer(refused)), "protocol")
    const c = await wire()
    if ((await guest.hosts()).length !== 1) throw new Error("early pins")
    await c.acceptWire(answer(c))
    if ((await guest.hosts()).length !== 2) throw new Error("wire pins")
    await expect(c.acceptWire(answer(c)), "protocol")
    // B has not enrolled the phone yet. Its own refusal cannot remove A.
    const b = hostId(other.hostPublicKey)
    sequence.push(other)
    await expect(run(guest.bootstrap({ hostId: b })), "host-refused")
    if ((await guest.device())?.id !== result.device.id) throw new Error("local refusal erased the phone")
    sequence.push(w, other)
    await expect(run(guest.fetchBuild({ async onManifest() { throw new Error("first host refused") } })), "host-refused")
    other.runner.devices.set(result.device.id, w.runner.devices.get(result.device.id)!)
    sequence.push(w, other)
    let preflights = 0
    const build = await run(guest.fetchBuild({ async onManifest() {
      if (++preflights === 1) throw new Error("unusable on A")
    } }))
    if (build.hostId !== b || preflights !== 2 || opens.at(-1) !== "open any " + b) throw new Error("failed preflight fallback")
    // One entry per batch. B is preferred but offline. A gets a new socket.
    maxHosts = 1
    const fromA = await run(guest.fetchBuild())
    if (fromA.hostId !== id || opens.at(-2) !== "open any " + b || opens.at(-1) !== "open any " + id) throw new Error("batch fallback")
    maxHosts = 16
    // A replacement on the other issuer must not block a wire on A or
    // send that issuer's pending key to A.
    const state = (await snapshot(slot, origin))!
    const issuer = new Vault(slot, origin, other.hostPublicKey, state.pins)
    const pending = await issuer.reserve({ ...await newKey(), origin, name: "new", createdAt: Date.now(), state: "pending" }, state.active)
    const live = await wire()
    if (live.deviceId !== result.device.id || !(await guest.pendingAttempt())) throw new Error("misrouted pending device")
    await issuer.remove(pending, "unknown")
    await live.acceptWire(answer(live))
    const observed = new Promise<void>(resolve => {
      const stop = guest.onHostsChanged(() => { void guest.hosts().then(hosts => {
        if (hosts.length === 1) { stop(); resolve() }
      }) })
    })
    dropped = [peer.hostKey]
    peer = undefined
    w.host.refreshPins()
    await run(observed)
    await expect(openGuest({ ...options, hostKey: dropped[0]! }), "pin-mismatch")
    w.host.closeDevice(result.device.id, 4002, "moved")
    if ((await run(live.ended)).advice !== "moved" || await guest.device()) throw new Error("moved")
    if (reads !== opens.length + 1) throw new Error("stale discovery")
  } finally { globalThis.fetch = original }
}
