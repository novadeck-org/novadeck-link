// SPDX-License-Identifier: GPL-3.0-or-later
// P3: what the channel's crypto costs on this device. Runs from the slot origin (served by the
// loader at /loader/bench.html); one screen of numbers and a Copy button. Its own IndexedDB
// database, never the link's.
import { x25519 } from "@noble/curves/ed25519.js"

import { prologue, encodeOffer, encodeSelection } from "../src/negotiate.ts"
import { CipherState, generateKeyPair, Initiator, maxNoiseMessage, Responder } from "../src/noise.ts"

const benchDb = "novadeck-link-bench"
const now = () => performance.now()
const tick = () => new Promise((r) => setTimeout(r, 0))

/** Repeat `run` for at least `ms`, after a short warm-up; time per call in ms. */
const timeIt = async (run: () => unknown, ms: number): Promise<{ per: number; n: number }> => {
  for (let i = 0; i < 3; i++) await run()
  let n = 0
  const start = now()
  while (now() - start < ms) {
    await run()
    n++
    if (n % 16 === 0) await tick()
  }
  return { per: (now() - start) / n, n }
}

const idb = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const storedSigningKey = async (): Promise<CryptoKey> => {
  await idb(indexedDB.deleteDatabase(benchDb) as unknown as IDBRequest<undefined>)
  const open = indexedDB.open(benchDb, 1)
  open.onupgradeneeded = () => open.result.createObjectStore("keys")
  const db = await idb(open)
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair
  await idb(db.transaction("keys", "readwrite").objectStore("keys").put(pair.privateKey, "device"))
  const key = (await idb(db.transaction("keys").objectStore("keys").get("device"))) as CryptoKey
  db.close()
  return key
}

export type Results = Record<string, string>

export const runBench = async (report: (line: string, value: string) => void): Promise<Results> => {
  const out: Results = {}
  const put = (k: string, v: string) => {
    out[k] = v
    report(k, v)
  }
  put("user agent", navigator.userAgent)
  put("cores", String(navigator.hardwareConcurrency ?? "?"))

  // Transport: full 64 KiB Noise messages (the largest a fragment can be).
  const size = maxNoiseMessage - 16
  const key = crypto.getRandomValues(new Uint8Array(32))
  const sender = new CipherState(key)
  const receiver = new CipherState(key)
  const plain = crypto.getRandomValues(new Uint8Array(size))
  // Rounds of 32 messages (2 MiB held at most): seal them, then open them, each timed.
  let sealMs = 0
  let openMs = 0
  let messages = 0
  const until = now() + 3000
  while (now() < until) {
    const batch: Uint8Array[] = []
    let t = now()
    for (let k = 0; k < 32; k++) batch.push(sender.seal(plain))
    sealMs += now() - t
    t = now()
    for (const m of batch) receiver.open(m)
    openMs += now() - t
    messages += 32
    await tick()
  }
  const rate = (ms: number) => `${((messages * size) / 1048576 / (ms / 1000)).toFixed(1)} MB/s (${(ms / messages).toFixed(2)} ms/msg)`
  put("seal 64 KiB", rate(sealMs))
  put("open 64 KiB", rate(openMs))

  // Handshake: one X25519, and a whole NK handshake as both ends (keys made outside the timing).
  const a = generateKeyPair()
  const b = generateKeyPair()
  const dh = await timeIt(() => x25519.getSharedSecret(a.secretKey, b.publicKey), 1000)
  put("x25519", `${dh.per.toFixed(2)} ms`)
  const host = generateKeyPair()
  const p = prologue(encodeOffer([1]), encodeSelection(1), "cc5gqlek2e2rhfy6rnliqgvlrp", "https://cc5gqlek2e2rhfy6rnliqgvlrp.novadeck.link")
  const guestSide = await timeIt(() => {
    const ini = new Initiator(p, host.publicKey)
    const res = new Responder(p, host)
    res.readMessage1(ini.writeMessage1())
    ini.readMessage2(res.writeMessage2().message)
  }, 1500)
  put("NK handshake, both ends", `${guestSide.per.toFixed(2)} ms (incl. 2 ephemeral keygens, 4 X25519)`)
  const guestOnly = await timeIt(() => {
    const ini = new Initiator(p, host.publicKey)
    const msg1 = ini.writeMessage1()
    void msg1
  }, 1000)
  put("NK message 1 (guest)", `${guestOnly.per.toFixed(2)} ms`)

  // Device key: non-extractable P-256 from IndexedDB, as the guest signs proofs and nonces.
  const deviceKey = await storedSigningKey()
  const message = crypto.getRandomValues(new Uint8Array(37))
  const sign = await timeIt(() => crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, deviceKey, message), 1000)
  put("P-256 sign (IndexedDB key)", `${sign.per.toFixed(2)} ms`)
  await idb(indexedDB.deleteDatabase(benchDb) as unknown as IDBRequest<undefined>)
  put("done", new Date().toISOString())
  return out
}

const page = () => {
  const table = document.getElementById("results")!
  const status = document.getElementById("status")!
  const copy = document.getElementById("copy") as HTMLButtonElement
  let lines: string[] = []
  const report = (k: string, v: string) => {
    lines.push(`${k}: ${v}`)
    const row = document.createElement("tr")
    const th = document.createElement("th")
    const td = document.createElement("td")
    th.textContent = k
    td.textContent = v
    row.append(th, td)
    table.append(row)
  }
  copy.onclick = () => void navigator.clipboard.writeText(lines.join("\n")).then(() => (copy.textContent = "Copied"))
  const start = document.getElementById("run") as HTMLButtonElement
  const go = async () => {
    start.disabled = copy.disabled = true
    table.replaceChildren()
    lines = []
    status.textContent = "Running, about 10 s. Keep the screen on."
    try {
      const r = await runBench(report)
      ;(globalThis as { benchResults?: Results }).benchResults = r
      status.textContent = "Done."
    } catch (e) {
      status.textContent = `Failed: ${String(e)}`
      ;(globalThis as { benchResults?: unknown }).benchResults = { error: String(e) }
    }
    start.disabled = copy.disabled = false
  }
  start.onclick = () => void go()
  if (new URLSearchParams(location.search).has("auto")) void go()
}
page()
