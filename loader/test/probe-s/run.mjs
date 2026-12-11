// SPDX-License-Identifier: GPL-3.0-or-later
// Run with Node, or pass --serve for an Android WebView with adb reverse.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { chromium, firefox, webkit } from "@playwright/test"
import { envelope, frame, hash, policy, readVector } from "../signed/fixture.mjs"

const local = path => fileURLToPath(new URL(path, import.meta.url))
const bundle = async options => (await build({ bundle: true, minify: true, format: "iife", target: "es2022", write: false, ...options })).outputFiles[0].contents
const worker = await bundle({ entryPoints: [local("worker.ts")] })
const signed = await envelope()
const expected = hash(await readVector("build.statement"))
const cases = [
  { envelope: signed, policy: await policy(), frames: [frame] },
  { envelope: { ...signed, signature: Buffer.alloc(64).toString("base64") }, policy: await policy(), frames: [frame] },
]
const html = `<!DOCTYPE html><title>Probe S</title><pre>Running</pre><script type="module">
try {
  await navigator.serviceWorker.register("/sw.js")
  const { active } = await navigator.serviceWorker.ready
  const replies = []
  for (const data of await (await fetch("/cases")).json()) {
    const channel = new MessageChannel()
    const reply = new Promise(resolve => channel.port1.onmessage = event => resolve(event.data))
    active.postMessage(data, [channel.port2])
    replies.push(await reply)
    channel.port1.close()
  }
  document.querySelector("pre").textContent = JSON.stringify(replies)
} catch (error) { document.querySelector("pre").textContent = String(error) }
</script>`
const server = createServer((req, res) => {
  const [type, body] = req.url === "/sw.js" ? ["text/javascript", worker] :
    req.url === "/cases" ? ["application/json", JSON.stringify(cases)] : ["text/html", html]
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" }).end(body)
})
const serve = process.argv.includes("--serve")
server.listen(serve ? Number(process.env.PORT ?? 0) : 0, "127.0.0.1")
await once(server, "listening")
const url = `http://127.0.0.1:${server.address().port}`
console.log(url, "expected", expected)
if (!serve) {
  try {
    for (const browserType of [chromium, webkit, firefox]) {
      const browser = await browserType.launch()
      try {
        const page = await browser.newPage()
        await page.goto(url)
        await page.waitForFunction(() => document.querySelector("pre").textContent !== "Running")
        assert.deepEqual(JSON.parse(await page.locator("pre").innerText()), [{ id: expected }, { refused: true }])
        console.log(browserType.name(), browser.version(), "verified and refused")
      } finally { await browser.close() }
    }
  } finally { server.close() }
}
