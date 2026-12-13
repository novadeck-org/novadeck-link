// SPDX-License-Identifier: GPL-3.0-or-later
// P7 (design §Probes): the Node relay's memory under (a) 16 pairs whose guests stop reading,
// (b) 16 pairs whose hosts ignore credit against honest, slow receivers, (c) 8 busy slots at once.
// Raw endpoints (no channel): they misbehave on purpose. Each case gets a fresh relay on a free
// port on ::1 (our own child, stopped after); RSS is sampled from /proc every 50 ms.
// `node test/loops/p7.ts`
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { b64u } from "../../src/bytes.ts"
import { admissionHeader, generateHostKey, generateSlotKey, knockOf, slotOf } from "../../src/host/index.ts"

const root = fileURLToPath(new URL("../../../", import.meta.url))
// `ws` comes from the relay's own package (the client doesn't depend on it); typed here as used.
type Socket = {
  readonly readyState: number
  readonly bufferedAmount: number
  readonly _socket: { pause(): void; resume(): void }
  send(data: string | Buffer): void
  close(): void
  terminate(): void
  on(event: string, listener: (...args: any[]) => void): void
  once(event: string, listener: (...args: any[]) => void): void
  off(event: string, listener: (...args: any[]) => void): void
}
const WS = createRequire(join(root, "node/package.json"))("ws") as { new (url: string, options?: object): Socket; readonly OPEN: number }
const KiB = 1024
const MiB = 1024 * KiB
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const rss = (pid: number) => {
  const status = readFileSync(`/proc/${pid}/status`, "utf8")
  const kb = (key: string) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0)
  return { rss: kb("VmRSS") * 1024, hwm: kb("VmHWM") * 1024 }
}

const startRelay = async (): Promise<{ child: ChildProcess; port: number; stop: () => Promise<void> }> => {
  const port = await new Promise<number>((resolve) => {
    const s = createServer()
    s.listen(0, "::1", () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })
  const child = spawn(process.execPath, [join(root, "node/src/main.ts")], {
    cwd: root,
    env: { PATH: process.env["PATH"] ?? "", HOST: "::1", PORT: String(port), STATE_DIR: mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "p7-")), MODE: "open", DOMAIN: "localhost", ORIGIN: `http://{slot}.localhost:${port}`, IP_RATE: "1000000" },
    stdio: ["ignore", "pipe", "inherit"],
  })
  await new Promise<void>((resolve) => child.stdout!.on("data", (d: Buffer) => /listening/.test(String(d)) && resolve()))
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve()
      child.once("exit", () => resolve())
      child.kill("SIGTERM")
    })
  return { child, port, stop }
}

const opened = (s: Socket) => new Promise<void>((resolve, reject) => (s.once("open", () => resolve()), s.once("error", reject)))
const nextText = (s: Socket, test: (t: string) => boolean) =>
  new Promise<string>((resolve) => {
    const on = (d: Buffer, binary: boolean) => {
      if (binary) return
      const t = d.toString()
      if (test(t)) {
        s.off("message", on)
        resolve(t)
      }
    }
    s.on("message", on)
  })

type Pair = { guest: Socket; data: Socket; closes: { side: string; code: number; reason: string }[] }

const slot = async (port: number) => {
  const slotKey = generateSlotKey()
  const hostKey = generateHostKey()
  const name = slotOf(slotKey.publicKey)
  const host = `${name}.localhost:${port}`
  const origin = `http://${host}`
  const header = admissionHeader({ slotKey, hostPublicKey: hostKey.publicKey, origin, instance: crypto.getRandomValues(new Uint8Array(16)), minute: Math.floor(Date.now() / 60_000) })
  const control = new WS(`ws://${host}/v1/host`, { headers: { "novadeck-tunnel-admit": header }, closeTimeout: 2000 })
  await opened(control)
  const ping = setInterval(() => control.readyState === WS.OPEN && control.send("ping"), 20_000)
  const knock = b64u(knockOf(hostKey.publicKey))
  const pair = async (): Promise<Pair> => {
    const token = nextText(control, (t) => t.startsWith("open "))
    const guest = new WS(`ws://${host}/v1/guest`, { closeTimeout: 2000 })
    await opened(guest)
    const guestReady = nextText(guest, (t) => t === "ready host=" + knock)
    guest.send("open " + knock)
    const data = new WS(`ws://${host}/v1/data`, { headers: { "novadeck-tunnel-pair": (await token).slice(5) }, closeTimeout: 2000 })
    const dataReady = nextText(data, (t) => t.startsWith("ready"))
    await opened(data)
    await Promise.all([guestReady, dataReady])
    const p: Pair = { guest, data, closes: [] }
    guest.on("close", (code: number, reason: Buffer) => p.closes.push({ side: "guest", code, reason: reason.toString() }))
    data.on("close", (code: number, reason: Buffer) => p.closes.push({ side: "host", code, reason: reason.toString() }))
    return p
  }
  return { pair, close: () => (clearInterval(ping), control.close()) }
}

/** Honest receipts: `ack <total>` on each 256 KiB boundary of binary read. */
const receipts = (s: Socket, onBytes?: (n: number) => void) => {
  let total = 0
  s.on("message", (d: Buffer, binary: boolean) => {
    if (!binary) return
    const before = Math.floor(total / (256 * KiB))
    total += d.length
    onBytes?.(d.length)
    if (Math.floor(total / (256 * KiB)) > before && s.readyState === WS.OPEN) s.send(`ack ${total}`)
  })
}

/** Writes full 65,535-byte messages as fast as the socket takes them (keeping its own buffer under 1 MiB). */
const flood = (s: Socket) => {
  const chunk = Buffer.alloc(65535, 7)
  const go = () => {
    while (s.readyState === WS.OPEN && s.bufferedAmount < MiB) s.send(chunk)
    if (s.readyState === WS.OPEN) setTimeout(go, 1)
  }
  go()
}

/** Writes 65,535 bytes every 10 ms: ~6.25 MiB/s, under the pair rate. */
const steady = (s: Socket) => {
  const chunk = Buffer.alloc(65535, 9)
  const timer = setInterval(() => (s.readyState === WS.OPEN ? s.send(chunk) : clearInterval(timer)), 10)
}

const measure = async (name: string, run: (port: number) => Promise<{ pairs: Pair[]; done: () => void; seconds: number }>) => {
  const relay = await startRelay()
  const pid = relay.child.pid!
  await sleep(300)
  const base = rss(pid).rss
  let peak = base
  const sampler = setInterval(() => (peak = Math.max(peak, rss(pid).rss)), 50)
  try {
    const { pairs, done, seconds } = await run(relay.port)
    await sleep(seconds * 1000)
    const closes = new Map<string, number>()
    for (const p of pairs) {
      const c = p.closes.find((x) => x.side === "host") ?? p.closes[0]
      const key = c ? `${c.code} ${c.reason}` : "open"
      closes.set(key, (closes.get(key) ?? 0) + 1)
    }
    done()
    await sleep(300)
    const hwm = rss(pid).hwm
    console.log(`${name}: relay RSS idle ${(base / MiB).toFixed(1)} MiB, peak ${(peak / MiB).toFixed(1)} MiB (+${((peak - base) / MiB).toFixed(1)}), VmHWM ${(hwm / MiB).toFixed(1)} MiB; pairs: ${[...closes].map(([k, n]) => `${n} × ${k}`).join(", ")}`)
  } finally {
    clearInterval(sampler)
    await relay.stop()
  }
}

await measure("(a) 16 pairs, guests stop reading", async (port) => {
  const s = await slot(port)
  const pairs: Pair[] = []
  for (let i = 0; i < 16; i++) pairs.push(await s.pair())
  for (const p of pairs) {
    ;p.guest._socket.pause()
    flood(p.data)
  }
  return { pairs, seconds: 8, done: () => (s.close(), pairs.forEach((p) => (p.guest.terminate(), p.data.terminate()))) }
})

await measure("(b) 16 pairs, hosts ignore credit, guests read 640 KiB/s and receipt honestly", async (port) => {
  const s = await slot(port)
  const pairs: Pair[] = []
  for (let i = 0; i < 16; i++) pairs.push(await s.pair())
  const timers: NodeJS.Timeout[] = []
  for (const p of pairs) {
    const sock = p.guest._socket
    let budget = 64 * KiB
    receipts(p.guest, (n) => {
      budget -= n
      if (budget <= 0) sock.pause()
    })
    timers.push(setInterval(() => ((budget = 64 * KiB), sock.resume()), 100))
    flood(p.data)
  }
  return { pairs, seconds: 10, done: () => (timers.forEach(clearInterval), s.close(), pairs.forEach((p) => (p.guest.terminate(), p.data.terminate()))) }
})

await measure("(c) 8 busy slots, both ways ~6 MiB/s each, honest receipts", async (port) => {
  const slots = await Promise.all(Array.from({ length: 8 }, () => slot(port)))
  const pairs = await Promise.all(slots.map((s) => s.pair()))
  for (const p of pairs) {
    receipts(p.guest)
    receipts(p.data)
    steady(p.data)
    steady(p.guest)
  }
  return { pairs, seconds: 10, done: () => (slots.forEach((s) => s.close()), pairs.forEach((p) => (p.guest.terminate(), p.data.terminate()))) }
})
