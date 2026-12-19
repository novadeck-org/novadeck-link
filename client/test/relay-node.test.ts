// SPDX-License-Identifier: GPL-3.0-or-later
// The endpoint relay side against the real Node relay (../node), in real time: the host role's
// admission, `open`, data dial and `ready` parsing; the guest's knock; receipts and credit through
// a real splice. The relay runs as a child process on a free port on ::1, stopped after.
import "./node-page.ts"
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"

import { openGuest, type Guest } from "../src/guest/index.ts"
import { admissionHeader, createHost, generateHostKey, generateSlotKey, slotOf, wsDial, type Host, type HostEvent, type WsClass } from "../src/host/index.ts"
import { openPeer, type WebSocketLike } from "../src/peer/index.ts"
import { StubRunner } from "./fixture.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const relayMain = join(root, "node/src/main.ts")
const present = existsSync(relayMain)

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer()
    s.once("error", reject)
    s.listen(0, "::1", () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })

let relay: ChildProcess | undefined
let port = 0

before(async () => {
  if (!present) return
  port = await freePort()
  const stateDir = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "link-relay-"))
  relay = spawn(process.execPath, [relayMain], {
    cwd: root,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOST: "::1",
      PORT: String(port),
      STATE_DIR: stateDir,
      LOADER_STUB: "1", // These channel checks exercise the relay, independently of loader artifacts.
      MODE: "open",
      DOMAIN: "localhost",
      ORIGIN: `http://{slot}.localhost:${port}`,
      IP_RATE: "1000000",
      CAP: "2621440", // the floor: any missing receipt passes it at once
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  await new Promise<void>((resolve, reject) => {
    let out = ""
    relay!.stdout!.on("data", (d: Buffer) => {
      out += d.toString()
      if (/listening on \d+/.test(out)) resolve()
    })
    relay!.once("exit", (code) => reject(new Error(`relay exited ${code}`)))
  })
})

after(async () => {
  const r = relay
  if (!r || r.exitCode !== null) return
  await new Promise<void>((resolve) => {
    r.once("exit", () => resolve())
    r.kill("SIGTERM")
  })
})

/** A computer on the relay: the runner's control socket (as @vinylz's runner keeps it) around the
 *  library's host role. */
/** `ws`, from the relay's own package (the client doesn't depend on it). */
const wsClass = present ? (createRequire(join(root, "node/package.json"))("ws") as WsClass) : undefined

const computer = async (options: { dial?: "ws" } = {}) => {
  const slotKey = generateSlotKey()
  const hostKey = generateHostKey()
  const slot = slotOf(slotKey.publicKey)
  const origin = `http://${slot}.localhost:${port}`
  const runner = new StubRunner()
  const events: HostEvent[] = []
  const runnerId = crypto.randomUUID()
  const host: Host = createHost({
    pool: { runnerId, pins: () => ({ add: [{ runnerId, hostKey: hostKey.publicKey }], drop: [] }) },
    hostKey,
    slot,
    origin,
    dataUrl: `ws://${slot}.localhost:${port}/v1/data`,
    maxSend: 40 * 1024 * 1024,
    ...(options.dial === "ws" && { dial: wsDial(wsClass!) }),
    wire: runner.wire,
    bootstrap: runner.bootstrap,
    onEvent: (e) => events.push(e),
  })
  runner.host = host
  const header = admissionHeader({
    slotKey,
    hostPublicKey: hostKey.publicKey,
    origin,
    instance: crypto.getRandomValues(new Uint8Array(16)),
    minute: Math.floor(Date.now() / 60_000),
  })
  const control = new WebSocket(`ws://${slot}.localhost:${port}/v1/host`, { headers: { "Novadeck-Tunnel-Admit": header } } as never)
  const controlTexts: string[] = []
  control.addEventListener("message", (e) => {
    const text = String(e.data)
    controlTexts.push(text)
    if (text.startsWith("open ")) {
      const token = text.slice(5)
      if (host.open(token) === "busy") control.send(`busy ${token}`)
    }
  })
  await new Promise<void>((resolve, reject) => {
    control.addEventListener("message", e => e.data === "admitted" ? resolve() : reject(new Error("expected admitted")), { once: true })
    control.addEventListener("close", (e) => reject(new Error(`control closed ${e.code} ${e.reason}`)), { once: true })
  })
  const guest = (): Promise<Guest> => openGuest({ slot, origin, hostKey: hostKey.publicKey })
  return {
    runnerId,
    slot,
    origin,
    hostKey: hostKey.publicKey,
    runner,
    host,
    events,
    controlTexts,
    guest,
    close: () => {
      host.closeAll()
      control.close(1000)
    },
  }
}

const opts = { skip: present ? false : "the Node relay isn't in this checkout" }

test("against the Node relay: sign in, wire, an 8 MiB download at the 2.5 MiB cap, through receipts and credit, fetchBuild, sign out", opts, async () => {
  const c = await computer()
  try {
    const g = await c.guest()
    c.runner.codes.add("c1")
    const states: string[] = []
    const signed = await g.signIn({ code: "c1", name: "phone", onState: (s) => states.push(s) })
    assert.ok(signed.ok, JSON.stringify(signed))
    assert.ok(states.includes("ready"))
    assert.equal(g.pinned, true)

    const w = await g.connect()
    const got: unknown[] = []
    let bytes = 0
    let done!: () => void
    const all = new Promise<void>((resolve) => (done = resolve))
    const accepted = Promise.withResolvers<void>()
    w.channel.listen((d) => {
      if (typeof d === "string") { got.push(JSON.parse(d)); accepted.resolve() }
      else {
        bytes += (d as ArrayBuffer).byteLength
        if (bytes >= 8 * 1024 * 1024) done()
      }
    })
    w.channel.send(JSON.stringify({ token: w.token }))
    await Promise.race([accepted.promise, w.ended])
    assert.deepEqual(got[0], { ok: true })
    await w.acceptWire({ channel: w.channel, deviceId: w.deviceId, runnerId: c.runnerId })
    w.channel.send("download 8388608")
    await Promise.race([all, new Promise((_, reject) => setTimeout(() => reject(new Error(`stuck at ${bytes}`)), 20_000))])
    assert.equal(bytes, 8 * 1024 * 1024)
    // Upload past several receipt boundaries: the guest's acks and the host's credit through the splice.
    for (let i = 0; i < 8; i++) w.channel.send(new Uint8Array(200 * 1024))
    const echoed = await new Promise<number>((resolve) => {
      let n = 0
      w.channel.listen((d) => typeof d === "string" && JSON.parse(d).got && ++n === 8 && resolve(n))
    })
    assert.equal(echoed, 8)
    w.channel.close()

    const build = await g.fetchBuild()
    assert.equal(build.files.get("assets/app.js")?.length, 300_000)
    assert.deepEqual(await g.signOut(), { told: true })
    assert.deepEqual(c.runner.signOuts.length, 1)
    assert.deepEqual(c.events.filter((e) => e.type === "relay-limits"), [])
  } finally {
    c.close()
  }
})

test("against the Node relay: a named open waits only for that key", opts, async () => {
  const c = await computer()
  try {
    const options = { slot: c.slot, origin: `http://${c.slot}.localhost:${port}`, hostKey: generateHostKey().publicKey }
    const wrong = await openGuest(options)
    const stopped = new AbortController()
    const states: string[] = []
    await assert.rejects(wrong.signIn({
      code: "x", name: "n", signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(5000)]),
      onState(state) {
        states.push(state)
        if (state === "waiting") stopped.abort()
      },
    }), { kind: "aborted" })
    assert.deepEqual(states, ["connecting", "waiting"])
    assert.equal(wrong.pinned, false)
    assert.deepEqual(c.runner.spent, [])
  } finally {
    c.close()
  }
})

test("against the Node relay: two tabs at once, and a fifth wire connection is refused device-limit", opts, async () => {
  const c = await computer()
  try {
    const g = await c.guest()
    c.runner.codes.add("c1")
    assert.ok((await g.signIn({ code: "c1", name: "phone" })).ok)
    const open = async () => {
      const w = await g.connect()
      const first = new Promise<unknown>((resolve) => w.channel.listen((d) => resolve(JSON.parse(d as string))))
      w.channel.send(JSON.stringify({ token: w.token }))
      return { w, first: await Promise.race([first, w.ended.then((e) => e)]) }
    }
    const four = await Promise.all([open(), open(), open(), open()])
    for (const t of four) assert.deepEqual(t.first, { ok: true })
    const fifth = await open()
    assert.equal((fifth.first as { code?: number; advice?: string }).advice, "too-many-tabs")
    for (const t of four) t.w.channel.close()
  } finally {
    c.close()
  }
})

test("against the Node relay: the documented Node dial, wsDial(ws), carries a whole session", opts, async () => {
  const c = await computer({ dial: "ws" })
  try {
    const g = await c.guest()
    c.runner.codes.add("c1")
    assert.ok((await g.signIn({ code: "c1", name: "phone" })).ok)
    const w = await g.connect()
    const first = new Promise<unknown>((resolve) => w.channel.listen((d) => resolve(JSON.parse(d as string))))
    w.channel.send(JSON.stringify({ token: w.token }))
    assert.deepEqual(await first, { ok: true })
    const build = await g.fetchBuild()
    assert.equal(build.files.size, 2)
    w.channel.close()
  } finally {
    c.close()
  }
})

test("against the Node relay: another computer joins on ws, and moves 8 MiB", opts, async () => {
  const c = await computer({ dial: "ws" })
  try {
    const Socket = wsClass as unknown as new (url: string, options: object) => WebSocketLike
    const peer = await openPeer({
      slot: c.slot,
      origin: c.origin,
      hostKey: c.hostKey,
      webSocket: (url) => new Socket(url, { closeTimeout: 2000, perMessageDeflate: false }),
    })
    let bytes = 0
    const admitted = Promise.withResolvers<unknown>()
    const all = Promise.withResolvers<void>()
    peer.channel.listen((data) => {
      if (typeof data === "string") return admitted.resolve(data)
      bytes += (data as ArrayBuffer).byteLength
      if (bytes === 8 * 1024 * 1024) all.resolve()
    })
    peer.channel.send(JSON.stringify({ token: c.runner.credential, peer: peer.proof }))
    assert.equal(await admitted.promise, '{"ok":true}')
    peer.channel.send(`download ${8 * 1024 * 1024}`)
    await all.promise
    peer.channel.close()
    assert.equal((await peer.ended).advice, "closed")
  } finally {
    c.close()
  }
})
