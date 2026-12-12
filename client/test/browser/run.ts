// SPDX-License-Identifier: GPL-3.0-or-later
// The browser check (Playwright Chromium, headless): bundles entry.ts and serves it through
// request routing, so no port is opened. `pnpm test:browser`. With LINK_PACKED set, the public
// entries come from the packed package installed there (test/pack/entries.ts).
import assert from "node:assert/strict"
import { resolve as resolvePath } from "node:path"
import { fileURLToPath } from "node:url"

import { build, type Plugin } from "esbuild"
import { chromium } from "playwright"

import { entries, packed } from "../pack/entries.ts"

const project = packed()
let redirected = 0
const fromPackage: Plugin = {
  name: "packed-entries",
  setup(b) {
    b.onResolve({ filter: /^\.{1,2}\// }, async (args) => {
      const target = entries[resolvePath(args.resolveDir, args.path)]
      if (project === null || target === undefined) return undefined
      redirected++
      const found = await b.resolve(target, { kind: args.kind, resolveDir: project })
      return found.errors.length > 0 ? { errors: found.errors } : { path: found.path }
    })
  },
}

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url))
const bundle = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "browser", target: "chrome120", write: false, metafile: true, plugins: [fromPackage],
  // The simulator yields with setImmediate; a browser gets the same macrotask from a MessageChannel.
  banner: { js: "if (!globalThis.setImmediate) { const c = new MessageChannel(); const q = []; c.port1.onmessage = () => q.shift()?.(); globalThis.setImmediate = (f) => { q.push(f); c.port2.postMessage(0) } }" },
})
const script = bundle.outputFiles[0]!.text
if (project !== null) {
  assert.ok(redirected > 0, "no import of a public entry was redirected to the package")
  const inputs = Object.keys(bundle.metafile.inputs)
  const sources = inputs.filter((i) => /(^|\/)src\/(index|host\/index|guest\/(index|engine))\.ts$/.test(i))
  assert.deepEqual(sources, [], "the bundle still holds a public entry's source")
  assert.ok(inputs.some((i) => i.includes("node_modules/@novadeck/link-client/dist/guest/index.js")), "the bundle has the packed guest")
  console.log(`ok bundle: ${redirected} imports of the public entries come from ${project}`)
}
const page = "https://link.test/"
const html = `<!doctype html><meta charset="utf-8"><title>link check</title><script type="module" src="/entry.js"></script>`

const browser = await chromium.launch()
try {
  const context = await browser.newContext()
  await context.route("https://link.test/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/entry.js") return route.fulfill({ contentType: "text/javascript", body: script })
    return route.fulfill({ contentType: "text/html", body: html })
  })
  const tab = await context.newPage()
  const errors: string[] = []
  tab.on("pageerror", (e) => errors.push(String(e)))
  const run = async (phase: string) => {
    await tab.goto(page)
    await tab.waitForFunction(() => "linkCheck" in globalThis)
    return tab.evaluate((p) => (globalThis as unknown as { linkCheck: (p: string) => Promise<unknown> }).linkCheck(p), phase)
  }
  const key = { isCryptoKey: true, type: "private", extractable: false, algorithm: "P-256", usages: ["sign"], exported: "refused", verifies: true }

  await run("clearOlderStore")
  const paired = (await run("pair")) as { device: string; stored: string }
  assert.deepEqual(paired, { device: paired.device, wire: { ok: true }, pinned: true, stored: paired.device, state: "active", key })
  console.log("ok pair: device key non-extractable in IndexedDB, signs a proof the host verifies, pin written")

  const reloaded = (await run("afterReload")) as Record<string, unknown>
  assert.deepEqual(reloaded, { ids: [paired.device], key, pinned: true, version: 2, expectedVersion: 2 })
  console.log("ok reload: the same key survives a reload and still signs")

  const signed = await run("signed") as { checked: boolean; fileBeforeHook: boolean; files: number; id: string }
  assert.deepEqual({ ...signed, id: undefined }, { checked: true, fileBeforeHook: false, files: 2, id: undefined })
  assert.match(signed.id, /^[0-9a-f]{64}$/)
  console.log("ok signed: exact envelope bytes, awaited preflight and statement-derived build id")

  const attemptId = await run("singletonWarning")
  const warning = { lastAttempt: { attemptId, outcome: "unconfirmed" }, id: paired.device, state: "active" }
  assert.deepEqual(await run("warningAfterReload"), { version: 2, ...warning })
  const observer = await context.newPage()
  await observer.goto(page)
  await observer.evaluate(() => (globalThis as unknown as { linkCheck: (p: string) => void }).linkCheck("observe"))
  await tab.bringToFront()
  const update = await run("updatePins") as { version: number; issuer: string }
  assert.equal(update.version, 2)
  assert.equal(update.issuer, paired.device)
  await observer.waitForFunction(() => document.title === "observed 2")
  await observer.close()
  assert.deepEqual(await run("warningAfterReload"), { version: 2, ...warning })
  assert.equal(await run("dismissWarning"), true)
  assert.deepEqual(await run("warningAfterReload"), { version: 2, ...warning, lastAttempt: undefined })
  console.log("ok pairing warning: preserved through singleton and multi-host reloads until explicit acknowledgement")
  assert.deepEqual(await run("reloadPins"), { id: paired.device, key, dropped: 2 })
  console.log("ok pins: blocked upgrade, competing transactions, removal, reload, atomic device promotion and corrupt row")

  await run("startReader")
  const second = await context.newPage()
  await second.goto(page)
  await second.evaluate(() => (globalThis as unknown as { linkCheck: (p: string) => Promise<void> }).linkCheck("dropFirst"))
  await tab.evaluate(() => (globalThis as unknown as { linkCheck: (p: string) => Promise<void> }).linkCheck("finishReader"))
  await second.close()
  console.log("ok pool invalidation: another tab removed a live and prepared host, survivor retained")
  await run("attempts")
  console.log("ok attempts: replacement, interruption, two sign-out generations, crash cleanup")
  await run("pool")
  console.log("ok pool: r2 selection, r1 fallback, wire acceptance, refresh and moved")
  assert.deepEqual(await run("wipe"), { left: [] })
  console.log("ok wipe: deleteStorage removes the database")
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
