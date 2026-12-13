// SPDX-License-Identifier: GPL-3.0-or-later
// P1's sustained upload against the real Node relay: 5 × 24 MiB in 192 KiB messages, a timeline
// of MiB acknowledged per second. `node test/loops/p1-up.ts` (spawns the relay on a free port on
// ::1 and stops it).
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import "../node-page.ts"
import { openGuest } from "../../src/guest/index.ts"
import { admissionHeader, createHost, generateHostKey, generateSlotKey, slotOf } from "../../src/host/index.ts"
import { StubRunner } from "../fixture.ts"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const port = await new Promise<number>((resolve) => {
  const s = createServer()
  s.listen(0, "::1", () => {
    const { port } = s.address() as { port: number }
    s.close(() => resolve(port))
  })
})
const relay = spawn(process.execPath, [join(root, "node/src/main.ts")], {
  cwd: root,
  env: { PATH: process.env["PATH"] ?? "", HOST: "::1", PORT: String(port), STATE_DIR: mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "p1-")), MODE: "open", DOMAIN: "localhost", ORIGIN: `http://{slot}.localhost:${port}`, IP_RATE: "1000000" },
  stdio: ["ignore", "pipe", "inherit"],
})
await new Promise<void>((resolve) => relay.stdout!.on("data", (d: Buffer) => /listening/.test(String(d)) && resolve()))
console.log(`relay pid ${relay.pid} on [::1]:${port}`)
try {
  const slotKey = generateSlotKey()
  const hostKey = generateHostKey()
  const slot = slotOf(slotKey.publicKey)
  const origin = `http://${slot}.localhost:${port}`
  const runner = new StubRunner()
  const runnerId = crypto.randomUUID()
  const host = createHost({ pool: { runnerId, pins: () => ({ add: [{ runnerId, hostKey: hostKey.publicKey }], drop: [] }) }, hostKey, slot, origin, dataUrl: `ws://${slot}.localhost:${port}/v1/data`, maxSend: 40 * 1024 * 1024, wire: runner.wire, bootstrap: runner.bootstrap })
  runner.host = host
  const header = admissionHeader({ slotKey, hostPublicKey: hostKey.publicKey, origin, instance: crypto.getRandomValues(new Uint8Array(16)), minute: Math.floor(Date.now() / 60_000) })
  const control = new WebSocket(`ws://${slot}.localhost:${port}/v1/host`, { headers: { "Novadeck-Tunnel-Admit": header } } as never)
  control.addEventListener("message", (e) => String(e.data).startsWith("open ") && host.open(String(e.data).slice(5)))
  await new Promise((r) => control.addEventListener("message", e => e.data === "admitted" && r(e), { once: true }))
  const guest = await openGuest({ slot, origin, hostKey: hostKey.publicKey })
  runner.codes.add("c")
  await guest.signIn({ code: "c", name: "p1" })
  const w = await guest.connect()
  let got = 0
  let ended: unknown = null
  void w.ended.then((e) => (ended = e))
  const answer = Promise.withResolvers<void>()
  w.channel.listen((d) => {
    if (d === '{"ok":true}') answer.resolve()
    else if (typeof d === "string" && d.startsWith('{"got"')) got++
  })
  w.channel.send(JSON.stringify({ token: w.token }))
  await answer.promise
  await w.acceptWire({ channel: w.channel, deviceId: w.deviceId, runnerId })
  const start = performance.now()
  for (let i = 0; i < 640; i++) w.channel.send(new Uint8Array(192 * 1024))
  const marks: string[] = []
  while (got < 640 && ended === null && performance.now() - start < 60_000) {
    await new Promise((r) => setTimeout(r, 1000))
    marks.push(`${Math.round((performance.now() - start) / 1000)}s:${((got * 192) / 1024).toFixed(0)}`)
  }
  console.log(`up 120 MiB: ${((performance.now() - start) / 1000).toFixed(1)} s, ended ${JSON.stringify(ended)}`)
  console.log(marks.join(" "))
  host.closeAll()
  control.close()
} finally {
  relay.kill("SIGTERM")
}
