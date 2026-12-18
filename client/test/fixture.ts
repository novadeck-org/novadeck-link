// SPDX-License-Identifier: GPL-3.0-or-later
// A host with a stub runner, and guests, on the simulated relay.

import { sha256 } from "@noble/hashes/sha2.js"

import { b64u, hex, utf8 } from "../src/bytes.ts"
import { openGuest, type Guest } from "../src/guest/index.ts"
import type { GuestOptions } from "../src/guest/engine.ts"
import { checkPeer } from "../src/peer/index.ts"
import { request, run, type DeviceRecord } from "../src/guest/store.ts"
import { encodeOffer } from "../src/negotiate.ts"
import {
  createHost,
  generateHostKey,
  knockOf,
  type Host,
  type HostEvent,
  type HostOptions,
  type HostWireConnection,
  type Manifest,
} from "../src/host/index.ts"
import { ClockView, SimRelay, VirtualClock, type LinkSpec, type RelayLimits } from "./sim.ts"

export const slot = "cc5gqlek2e2rhfy6rnliqgvlrp"
export const origin = `https://${slot}.novadeck.link`

/** Advance virtual time until `promise` settles (or `maxMs` passes). */
export const drive = async <T>(clock: VirtualClock, promise: Promise<T>, maxMs = 120_000, stepMs = 50): Promise<T> => {
  let done = false
  let value: T | undefined
  let error: unknown
  let failed = false
  promise.then(
    (v) => {
      done = true
      value = v
    },
    (e: unknown) => {
      done = true
      failed = true
      error = e
    },
  )
  for (let t = 0; t < maxMs && !done; t += stepMs) await clock.advance(stepMs)
  if (!done) throw new Error(`still pending after ${maxMs} ms of virtual time`)
  if (failed) throw error
  return value as T
}

/** The runner's side, reduced to what the library calls. */
export class StubRunner {
  readonly devices = new Map<string, { publicKey: Uint8Array; name: string }>()
  readonly revoked = new Set<string>()
  readonly codes = new Set<string>()
  readonly signOuts: string[] = []
  /** What a peer, another computer, is known by here. */
  readonly credential = "link-credential"
  /** Devices whose row the runner won't let be replaced (a `via` device, another origin's). */
  readonly unreplaceable = new Set<string>()
  readonly spent: string[] = []
  /** When set, sign-in finishes on the runner but its answer never reaches the guest. */
  loseNextAnswer = false
  readonly files = new Map<string, Uint8Array>([
    ["index.html", utf8("<!doctype html><meta http-equiv=Content-Security-Policy content=\"default-src 'self'\">")],
    ["assets/app.js", new Uint8Array(300_000).map((_, i) => i % 251)],
  ])
  readonly wireConnections: { connection: HostWireConnection; verdict: unknown }[] = []
  host!: Host

  manifest(): Manifest {
    return {
      build: "b1",
      files: [...this.files].map(([path, bytes]) => ({ path, size: bytes.length, sha256: hex(sha256(bytes)), headers: { "content-type": "text/plain" } })),
      viewerFrame: "00",
    }
  }

  /** A wire server: the first message is `{"token": …}`; then `echo`, `download <bytes>`, `size?`. */
  wire = (connection: HostWireConnection): void => {
    let verified = false
    const record = { connection, verdict: null as unknown }
    this.wireConnections.push(record)
    connection.channel.listen((data) => {
      if (!verified) {
        const { token, peer } = JSON.parse(data as string) as { token: string; peer?: string }
        const proof = peer !== undefined ? (token === this.credential ? checkPeer(peer, connection.handshakeHash) : null) : connection.checkToken(token, (id) => (this.revoked.has(id) ? undefined : this.devices.get(id)?.publicKey))
        if (proof === null) {
          record.verdict = false
          connection.channel.send(JSON.stringify({ refused: "unknown" }))
          return
        }
        if (!connection.bind(proof)) {
          record.verdict = "device-limit"
          return
        }
        verified = true
        record.verdict = proof.deviceId
        connection.channel.send(JSON.stringify({ ok: true }))
        return
      }
      if (typeof data === "string" && data.startsWith("download ")) {
        let left = Number(data.slice(9))
        while (left > 0) {
          const n = Math.min(left, 256 * 1024)
          connection.channel.send(new Uint8Array(n))
          left -= n
        }
        return
      }
      if (data === "quiet") return
      if (typeof data === "string" && data.startsWith("one ")) {
        const n = Number(data.slice(4))
        connection.channel.send(new Uint8Array(n).map((_, i) => (i * 7) % 256))
        return
      }
      if (data instanceof ArrayBuffer) {
        connection.channel.send(JSON.stringify({ got: data.byteLength }))
        return
      }
      connection.channel.send(data as string)
    })
  }

  bootstrap: HostOptions["bootstrap"] = {
    device: (id) => {
      if (this.revoked.has(id)) return { refused: "refused", words: "this phone was signed out" }
      const d = this.devices.get(id)
      return d ? { publicKey: d.publicKey } : { refused: "unknown" }
    },
    signIn: (request) => {
      const known = this.devices.get(request.deviceId)
      if (known) return { refused: "known-key" }
      // The runner's own `replaces` conditions (no `via`, this origin) come before the code.
      if (request.replaces && this.unreplaceable.has(request.replaces.deviceId)) return { refused: "bad-proof" }
      if (!this.codes.has(request.code)) return { refused: "code" }
      this.codes.delete(request.code)
      this.spent.push(request.code)
      if (request.replaces) {
        this.devices.delete(request.replaces.deviceId)
        this.host.closeDevice(request.replaces.deviceId)
      }
      this.devices.set(request.deviceId, { publicKey: request.publicKey, name: request.name })
      if (this.loseNextAnswer) {
        this.loseNextAnswer = false
        // The answer is lost: the connection drops before it's sent.
        queueMicrotask(() => this.host.closeDevice(request.deviceId, 4008, "lost"))
        return new Promise(() => {})
      }
      return { ok: true }
    },
    manifest: () => this.manifest(),
    file: (_id, path) => this.files.get(path),
    signOut: (id) => {
      this.signOuts.push(id)
      this.revoked.add(id)
      this.host.closeDevice(id)
    },
  }
}

export const devices = (origin: string): Promise<DeviceRecord[]> =>
  run(["devices"], "readonly", tx => request(tx.objectStore("devices").index("origin").getAll(origin)))

export type World = {
  readonly runnerId: string
  readonly clock: VirtualClock
  readonly relay: SimRelay
  readonly host: Host
  readonly hostClock: ClockView
  readonly runner: StubRunner
  readonly hostPublicKey: Uint8Array
  readonly events: HostEvent[]
  guest(options?: Partial<GuestOptions> & { versions?: number[]; view?: ClockView }): Promise<{ guest: Guest; view: ClockView }>
}

export const world = (options: { clock?: VirtualClock; pool?: HostOptions["pool"] | false; uplink?: LinkSpec; downlink?: LinkSpec; limits?: Partial<RelayLimits>; maxSend?: number; aggregateBudget?: number; hostOrigin?: string } = {}): World => {
  const clock = options.clock ?? new VirtualClock()
  const relay = new SimRelay(clock, options.limits)
  if (options.uplink) relay.uplink = options.uplink
  if (options.downlink) relay.downlink = options.downlink
  const hostKey = generateHostKey()
  relay.knock = b64u(knockOf(hostKey.publicKey))
  const runner = new StubRunner()
  const hostClock = new ClockView(clock)
  const events: HostEvent[] = []
  const runnerId = crypto.randomUUID()
  const host = createHost({
    hostKey,
    ...(options.pool !== false && { pool: options.pool ?? { runnerId, pins: () => ({ add: [{ runnerId, hostKey: hostKey.publicKey }], drop: [] }) } }),
    slot,
    origin: options.hostOrigin ?? origin,
    dataUrl: `wss://${slot}.novadeck.link/v1/data`,
    maxSend: options.maxSend ?? 40 * 1024 * 1024,
    ...(options.aggregateBudget !== undefined && { aggregateBudget: options.aggregateBudget }),
    dial: relay.dataSocket,
    wire: runner.wire,
    bootstrap: runner.bootstrap,
    onEvent: (e) => events.push(e),
    clock: hostClock,
  })
  runner.host = host
  relay.onOpen = (token) => {
    if (host.open(token) === "busy") {
      // The relay closes the guest 4001 busy; not needed by these tests.
    }
  }
  return {
    clock,
    relay,
    host,
    hostClock,
    runner,
    hostPublicKey: hostKey.publicKey,
    runnerId,
    events,
    guest: async (o = {}) => {
      globalThis.fetch = async () => Response.json({
        relay: "novadeck-link", configured: true, drained: false, layout: "wildcard",
        channels: [2], protocols: ["v1"], maxHosts: 16, ...relay.limits,
      })
      const view = o.view ?? new ClockView(clock)
      const options: GuestOptions = {
        slot,
        origin,
        hostKey: hostKey.publicKey,
        clock: view,
        pace: { rate: relay.limits.rate, burst: relay.limits.burst },
        webSocket: (url) => {
          const socket = relay.guestSocket(url)
          socket.view = view
          if (o.versions) {
            // Simulate an incompatible offer at the wire, without a test
            // bypass for the guest's channel floor.
            const send = socket.send.bind(socket)
            socket.send = data => {
              if (typeof data === "string") return send(data)
              socket.send = send
              send(encodeOffer(o.versions!))
            }
          }
          return socket
        },
        ...o,
      }
      return { guest: await openGuest(options), view }
    },
  }
}

/** Sign a guest in with a fresh code. */
export const pair = async (w: World, guest: Pick<Guest, "signIn">, code = `code-${Math.random()}`) => {
  w.runner.codes.add(code)
  const result = await drive(w.clock, guest.signIn({ code, name: "phone" }))
  if (!result.ok) throw new Error(`sign-in failed: ${JSON.stringify(result)}`)
  return result.device
}

/** Connect in wire mode and pass the stub runner's handshake. */
export const wire = async (w: World, guest: Pick<Guest, "connect">, name?: string) => {
  const c = await drive(w.clock, guest.connect())
  const received: unknown[] = []
  const answer = Promise.withResolvers<unknown>()
  c.channel.listen((d) => { received.push(d); answer.resolve(d) })
  c.channel.send(JSON.stringify({ token: c.token }))
  const reply = await drive(w.clock, Promise.race([answer.promise, c.ended]))
  if (reply === '{"ok":true}') await c.acceptWire({ channel: c.channel, deviceId: c.deviceId, runnerId: w.runnerId, ...(name && { name }) })
  return { c, received }
}
