// SPDX-License-Identifier: GPL-3.0-or-later
// How late a host socket hears a close the relay passes on, by socket kind (Node's global
// WebSocket, `ws` as is, `ws` with closeTimeout 2000): (1) the guest closes, the pair's data socket
// should hear it; (2) a newer admission supersedes the control socket (`1000 superseded`).
// Against `wrangler dev` (RELAY=cloudflare, CLOUDFLARE_DIR=<the relay branch's cloudflare/>, built)
// or the Node relay (default). Runs the relay as our own process group on a free ::1 port.
// `node test/loops/close-lag.ts`
import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { b64u } from "../../src/bytes.ts"
import { admissionHeader, generateHostKey, generateSlotKey, knockOf, slotOf } from "../../src/host/index.ts"

const root = fileURLToPath(new URL("../../../", import.meta.url))
type Ws = {
  readyState: number
  send(d: string | Buffer): void
  close(code?: number, reason?: string): void
  terminate?(): void
  addEventListener(event: string, f: (e: any) => void, o?: { once?: boolean }): void
}
const WsLib = createRequire(join(root, "node/package.json"))("ws") as { new (url: string, o?: object): Ws }
type Kind = "global" | "ws" | "ws-2s"
const open = (kind: Kind, url: string, headers: Record<string, string> = {}): Ws =>
  kind === "global"
    ? (new WebSocket(url, { headers } as never) as unknown as Ws)
    : new WsLib(url, { headers, ...(kind === "ws-2s" && { closeTimeout: 2000 }) })
const opened = (s: Ws) => new Promise<void>((resolve, reject) => (s.addEventListener("open", () => resolve(), { once: true }), s.addEventListener("error", (e) => reject(new Error(String(e?.message ?? e))), { once: true })))
const text = (s: Ws, test: (t: string) => boolean) =>
  new Promise<string>((resolve) => s.addEventListener("message", (e) => typeof e.data === "string" && test(e.data) && resolve(e.data)))
const closed = (s: Ws) => new Promise<{ code: number; reason: string; at: number }>((resolve) => s.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason, at: performance.now() }), { once: true }))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer()
    s.listen(0, "::1", () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })

const startRelay = async (): Promise<{ port: number; stop: () => Promise<void> }> => {
  const port = await freePort()
  const scratch = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "lag-"))
  const vars = { MODE: "open", DOMAIN: "localhost", ORIGIN: `http://{slot}.localhost:${port}`, IP_RATE: "1000000" }
  let child: ChildProcess
  if (process.env["RELAY"] === "cloudflare") {
    const dir = process.env["CLOUDFLARE_DIR"]!
    const home = join(scratch, "home")
    mkdirSync(home, { recursive: true })
    const keys = ["MODE", "ADMIT_SECRET", "DOMAIN", "ORIGIN", "DRAIN", "RATE", "BURST", "CAP", "COMMIT", "TEST_TIMESCALE", "IP_RATE"]
    const args = keys.flatMap((k) => ["--var", `${k}:${(vars as Record<string, string>)[k] ?? ""}`])
    child = spawn(join(dir, "node_modules/.bin/wrangler"), ["dev", "--port", String(port), "--ip", "::1", "--persist-to", join(scratch, "wrangler"), "--show-interactive-dev-session=false", ...args], {
      cwd: dir,
      detached: true,
      env: { PATH: process.env["PATH"] ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), WRANGLER_SEND_METRICS: "false", CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    await new Promise<void>((resolve, reject) => {
      let log = ""
      const on = (d: Buffer) => ((log += String(d)), log.includes("Ready on") && resolve())
      child.stdout!.on("data", on)
      child.stderr!.on("data", on)
      child.once("exit", (code) => reject(new Error(`wrangler exited ${code}\n${log}`)))
    })
  } else {
    child = spawn(process.execPath, [join(root, "node/src/main.ts")], { cwd: root, detached: true, env: { PATH: process.env["PATH"] ?? "", HOST: "::1", PORT: String(port), STATE_DIR: scratch, ...vars }, stdio: ["ignore", "pipe", "inherit"] })
    await new Promise<void>((resolve) => child.stdout!.on("data", (d: Buffer) => /listening/.test(String(d)) && resolve()))
  }
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve()
      child.once("exit", () => resolve())
      process.kill(-child.pid!, "SIGTERM") // our own process group (wrangler and its workerd)
    })
  return { port, stop }
}

const computer = (port: number) => {
  const slotKey = generateSlotKey()
  const hostKey = generateHostKey()
  const host = `${slotOf(slotKey.publicKey)}.localhost:${port}`
  const header = () => admissionHeader({ slotKey, hostPublicKey: hostKey.publicKey, origin: `http://${host}`, instance: crypto.getRandomValues(new Uint8Array(16)), minute: Math.floor(Date.now() / 60_000) })
  return { host, header, knock: b64u(knockOf(hostKey.publicKey)) }
}

const guestCloseLag = async (port: number, kind: Kind) => {
  const c = computer(port)
  const control = open("global", `ws://${c.host}/v1/host`, { "novadeck-tunnel-admit": c.header() })
  await opened(control)
  const token = text(control, (t) => t.startsWith("open "))
  const guest = open("global", `ws://${c.host}/v1/guest`)
  await opened(guest)
  const guestReady = text(guest, (t) => t === "ready host=" + c.knock)
  guest.send("open " + c.knock)
  const data = open(kind, `ws://${c.host}/v1/data`, { "novadeck-tunnel-pair": (await token).slice(5) })
  const dataReady = text(data, (t) => t.startsWith("ready"))
  await opened(data)
  await Promise.all([guestReady, dataReady])
  const heard = closed(data)
  await sleep(200)
  const at = performance.now()
  guest.close(4002, "signed-out")
  const r = await Promise.race([heard, sleep(45_000).then(() => null)])
  control.close()
  return r ? `${Math.round(r.at - at)} ms (${r.code} ${r.reason})` : "no close in 45 s"
}

const supersededLag = async (port: number, kind: Kind) => {
  const c = computer(port)
  const first = open(kind, `ws://${c.host}/v1/host`, { "novadeck-tunnel-admit": c.header() })
  await opened(first)
  const heard = closed(first)
  await sleep(200)
  const at = performance.now()
  const second = open("global", `ws://${c.host}/v1/host`, { "novadeck-tunnel-admit": c.header() })
  await opened(second)
  const r = await Promise.race([heard, sleep(45_000).then(() => null)])
  second.close()
  return r ? `${Math.round(r.at - at)} ms (${r.code} ${r.reason})` : "no close in 45 s"
}

const relay = await startRelay()
try {
  console.log(`relay: ${process.env["RELAY"] ?? "node"} on [::1]:${relay.port}`)
  for (const kind of ["global", "ws", "ws-2s"] as Kind[]) {
    console.log(`${kind}: guest close → data socket hears it: ${await guestCloseLag(relay.port, kind)}; superseded control socket: ${await supersededLag(relay.port, kind)}`)
  }
} finally {
  await relay.stop()
}
