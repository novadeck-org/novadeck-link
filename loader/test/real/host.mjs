// SPDX-License-Identifier: GPL-3.0-or-later
// A minimal host for the loader's end-to-end tests: what Novadeck's runner does in
// `backend/runner/src/tunnel/`, cut to the parts a pairing and a build fetch need. It keeps the
// control socket to the relay (admission, ping, `open` → dial or `busy`), and answers bootstrap
// with the channel library's host role: sign-in codes, devices, and a small app build.
import { randomBytes, randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"

/**
 * Starts a host on the relay at `relay` (its http base, e.g. http://localhost:8787), for the
 * origin `originOf(slot)` gives. `build` is `{ manifest, files }` as test/stub/server.mjs makes.
 */
export const startHost = async ({ relay, originOf, build, signed, pool = true, protocol = "r1", secret, rebind, hostKey: givenHostKey, slotKey: givenSlotKey }) => {
  // LINK_CLIENT_HOST names the host role's entry when the package isn't in this workspace yet.
  const lib = await import(process.env.LINK_CLIENT_HOST ? pathToFileURL(process.env.LINK_CLIENT_HOST).href : "@novadeck/link-client/host")
  const slotKey = givenSlotKey ?? lib.generateSlotKey()
  const hostKey = givenHostKey ?? lib.generateHostKey()
  const slot = lib.slotOf(slotKey.publicKey)
  const origin = originOf(slot)
  const ws = origin.replace(/^http/, "ws")
  // `loseAnswer`: the next sign-in is registered, and its answer never reaches the phone.
  // `dropHellos`: that many `hello`s end with their connection dropped, unanswered.
  const state = { build, peers: [], drop: [], codes: new Set(), devices: new Map(), events: [], fileRequests: [], here: false, loseAnswer: false, dropHellos: 0 }
  // The connection drops before the answer is sent (4008, as a lost one reads), and the answer
  // never comes.
  const dropped = () => {
    queueMicrotask(() => host.closeAll(4008, "lost"))
    return new Promise(() => {})
  }
  const instance = randomBytes(16)

  const version = await (await fetch(`${origin}/version`)).json()
  const offset = version.time - Date.now()

  const runnerId = randomUUID()
  const host = lib.createHost({
    ...(pool && { pool: { runnerId, pins: () => ({ add: [{ runnerId, hostKey: hostKey.publicKey }, ...state.peers], drop: state.drop }) } }),
    hostKey,
    slot,
    origin,
    dataUrl: `${ws}/${protocol}/data`,
    maxSend: 40 * 1024 * 1024,
    wire: (connection) => connection.close(1000, "no wire in the loader's tests"),
    onEvent: (event) => state.events.push(event),
    bootstrap: {
      device: (id) => {
        if (state.dropHellos > 0) {
          state.dropHellos -= 1
          return dropped()
        }
        const device = state.devices.get(id)
        if (!device) return { refused: "unknown" }
        if (device.revoked) return pool ? { refused: "revoked" } : { refused: "refused", words: "This phone was removed." }
        return { publicKey: device.publicKey }
      },
      signIn: (request) => {
        const known = state.devices.get(request.deviceId)
        if (known && Buffer.compare(Buffer.from(known.publicKey), Buffer.from(request.publicKey)) === 0) return { refused: "known-key" }
        if (!state.codes.delete(request.code)) return { refused: "code" }
        state.devices.set(request.deviceId, { publicKey: request.publicKey, name: request.name })
        if (state.loseAnswer) {
          state.loseAnswer = false
          return dropped()
        }
        return { ok: true }
      },
      ...(signed && { signed: () => signed }),
      manifest: () => state.build.manifest,
      file: (_device, path, buildId) => {
        state.fileRequests.push({ path, buildId })
        const file = state.build.files[path]
        return file ? new Uint8Array(file.bytes) : undefined
      },
      signOut: (id) => {
        const device = state.devices.get(id)
        if (device) device.revoked = true
      },
    },
  })

  let control
  let pinger
  const connect = () =>
    new Promise((resolve, reject) => {
      const header = lib.admissionHeader({
        protocol,
        slotKey,
        hostPublicKey: hostKey.publicKey,
        origin,
        instance,
        minute: Math.floor((Date.now() + offset) / 60_000),
        ...(secret ? { secret } : {}),
        ...(rebind ? { rebind } : {}),
      })
      const socket = new WebSocket(`${ws}/${protocol}/host`, { headers: { "Novadeck-Tunnel-Admit": header } })
      socket.addEventListener("open", () => {
        state.here = true
        pinger = setInterval(() => socket.send("ping"), 30_000)
        if (protocol === "r1") resolve(socket)
      })
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return
        const [word, token] = event.data.split(" ")
        if (word === "admitted") resolve(socket)
        if (word === "open" && token && host.open(token) === "busy") socket.send(`busy ${token}`)
      })
      socket.addEventListener("error", () => reject(new Error("the relay refused the host")))
      socket.addEventListener("close", () => {
        reject(new Error("the relay closed before admission"))
        state.here = false
        clearInterval(pinger)
      })
      control = socket
    })
  await connect()

  return {
    slot,
    origin,
    state,
    runnerId, knock: lib.b64u(lib.knockOf(hostKey.publicKey)),
    hostKey: Buffer.from(hostKey.publicKey).toString("base64url"),
    keys: { slotKey, hostKey },
    /** A fresh sign-in code, and the link a QR code would carry. */
    invite: () => {
      const code = randomBytes(10).toString("hex").toUpperCase().slice(0, 16)
      state.codes.add(code)
      return { code, link: `${origin}/#t1.${Buffer.from(hostKey.publicKey).toString("base64url")}.${code}` }
    },
    /** The computer goes away: control socket and every connection closed. */
    leave: async () => {
      host.closeAll(1001, "leaving")
      control?.close(1000)
      await new Promise((resolve) => setTimeout(resolve, 100))
    },
    /** It comes back on a fresh control socket. */
    back: () => connect(),
    revoke: (id) => {
      const device = state.devices.get(id)
      if (device) device.revoked = true
      host.closeDevice(id)
    },
    stop: async () => {
      host.closeAll(1001, "stopping")
      control?.close(1000)
      clearInterval(pinger)
    },
  }
}
