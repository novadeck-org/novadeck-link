// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { chromium, firefox, webkit } from "@playwright/test"
import { buildIdOf, readManifest } from "../../src/shared/manifest.ts"
import { envelope, frame, hash, policy, readVector, signedManifest } from "../signed/fixture.mjs"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const original = "6c9a7b1"

export const fixture = async (signed = true) => {
  const wire = await envelope()
  if (!signed) delete wire.signature
  const manifest = JSON.parse(await readVector("build.manifest"))
  const bodies = Object.fromEntries(await Promise.all(manifest.files.map(async (file) => [file.path, [...await readVector(`web/${file.file}`)]])))
  return { signed: wire, manifest, bodies, id: hash(Buffer.from(wire.statement, "base64")) }
}

export const oldFixture = async () => {
  const build = await fixture(false)
  const manifest = readManifest(build.manifest)
  assert.equal(typeof manifest, "object")
  return { ...build, manifest, id: await buildIdOf(manifest) }
}

export const variantFixture = async () => {
  const build = await fixture()
  for (const [path, before, after] of [
    ["index.html", "Probe S", "Probe S second build"],
    ["assets/worker.js", "ready", "ready-second-build"],
  ]) {
    const body = Buffer.from(Buffer.from(build.bodies[path]).toString().replace(before, after))
    build.bodies[path] = [...body]
    const entry = build.manifest.files.find((file) => file.path === path)
    entry.size = body.length
    entry.sha256 = hash(body)
  }
  build.signed = await signedManifest(build.manifest)
  build.id = hash(Buffer.from(build.signed.statement, "base64"))
  return build
}

const bridgeBundle = async () => (await esbuild.build({
  stdin: {
    contents: `import { ensureWorker, resumeTarget } from "./loader/src/page/worker.ts"
const target = resumeTarget(location.hash, location.origin)
history.replaceState(null, "", "/")
void ensureWorker(Number(document.documentElement.dataset.revision)).then(() => {
  if (!target) throw new Error("incomplete adoption bridge")
  location.replace(target.href)
}).catch(error => {
  globalThis.bridgeFailure = { name: error.name, constructor: error.constructor.name, message: error.message, stack: error.stack }
  void navigator.serviceWorker.getRegistration("/app/").then(registration => {
    bridgeFailure.registration = {
      active: registration?.active?.state,
      script: registration?.active?.scriptURL,
      waiting: registration?.waiting?.state,
      installing: registration?.installing?.state,
    }
  }).catch(() => undefined)
  throw error
})`,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
})).outputFiles[0].text

const bundle = async (rules, { legacy = false, observeUpdates = false } = {}) => {
  const options = {
    bundle: true, write: false, format: "iife", platform: "browser", target: "es2022",
    ...(observeUpdates ? { banner: { js: `
globalThis.updateObserver = { calls: 0, global: crypto.randomUUID(), pending: [], clock: performance.now.bind(performance) }
self.registration.update = () => {
  updateObserver.calls++
  return new Promise(resolve => updateObserver.pending.push(resolve))
}
updateObserver.finish = () => { for (const resolve of updateObserver.pending.splice(0)) resolve() }
` } } : {}),
    define: {
      __RELAY_POLICY__: JSON.stringify(rules),
      __VIEWER_FRAMES__: JSON.stringify([frame]),
      __OFFLINE_HTML__: JSON.stringify("<!doctype html><title>Offline</title>"),
      __OFFLINE_POLICY__: JSON.stringify("default-src 'none'"),
    },
  }
  if (!legacy) return (await esbuild.build({ ...options, entryPoints: [new URL("../../src/sw/sw.ts", import.meta.url).pathname] })).outputFiles[0].text
  // Every imported source comes from the same immutable pre-rollout commit.
  return (await esbuild.build({
    ...options,
    entryPoints: ["loader/src/sw/sw.ts"],
    plugins: [{ name: "original-worker", setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path, importer }) => ({
        path: importer ? posix.normalize(posix.join(dirname(importer), path)) : path,
        namespace: "original",
      }))
      build.onLoad({ filter: /.*/, namespace: "original" }, ({ path }) => ({
        contents: execFileSync("git", ["-C", root, "show", `${original}:${path}`], { encoding: "utf8" }),
        loader: "ts",
      }))
    } }],
  })).outputFiles[0].text
}

export const start = async (browserName) => {
  let script = await bundle(await policy("any"))
  const bridge = await bridgeBundle()
  console.log(JSON.stringify({ bridge: "production registration and resume", sha256: hash(Buffer.from(bridge)) }))
  let revision = 1
  let failUpdate = false
  const requests = []
  const serve = (request, response) => {
    const url = new URL(request.url, "http://localhost")
    requests.push(url.pathname)
    response.setHeader("cache-control", "no-store")
    if (url.pathname === "/sw.js") {
      response.writeHead(failUpdate ? 503 : 200, { "content-type": "text/javascript", "service-worker-allowed": "/app/" })
      response.end(failUpdate ? "unavailable" : script)
      return
    }
    if (url.pathname === "/version") {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ origin: "single", boundSlot: null }))
      return
    }
    if (url.pathname === "/" && url.searchParams.get("from") === "adopt") {
      response.setHeader("content-type", "text/html")
      response.end(`<!doctype html><html data-revision="${revision}"><title>Adopting policy</title><script type="module" src="/bridge.js"></script></html>`)
      return
    }
    if (url.pathname === "/bridge.js") {
      response.setHeader("content-type", "text/javascript")
      response.end(bridge)
      return
    }
    if (url.pathname.startsWith("/app/")) {
      response.writeHead(599, { "content-type": "text/plain" })
      response.end("NETWORK FALLTHROUGH")
      return
    }
    response.setHeader("content-type", "text/html")
    response.end("<!doctype html><title>Loader</title><p>Loader</p>")
  }
  const servers = [createServer(serve), createServer(serve)]
  await Promise.all(servers.map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))))
  const origins = servers.map((server) => `http://127.0.0.1:${server.address().port}`)
  const origin = origins[0]
  const persistent = browserName === "webkit" && process.env.CUTOVER_WEBKIT_EPHEMERAL !== "1"
  const contexts = new Map()
  let browser
  try { if (!persistent) browser = await ({ chromium, firefox, webkit })[browserName].launch({ headless: true }) }
  catch (error) {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
    throw error
  }
  const closeContext = async (context) => {
    const profile = contexts.get(context)
    contexts.delete(context)
    await context.close()
    if (profile) await rm(profile, { recursive: true, force: true })
  }
  return {
    browser, origin, origins, requests,
    async source(rules, options = {}) {
      script = await bundle(rules, options)
      if (options.missFirstStateRead) {
        // WebKit can miss the persisted entry on the replacement worker's first lookup.
        script = `const matchState = Cache.prototype.match
Cache.prototype.match = function(request, options) {
  if (new URL(request.url ?? request, self.location.href).pathname === "/__nd/state") {
    Cache.prototype.match = matchState
    return Promise.resolve(undefined)
  }
  return matchState.call(this, request, options)
}
` + script
      }
      revision = rules.revision
      console.log(JSON.stringify({ worker: options.legacy ? original : "production", revision: rules.revision, mode: rules.mode, observeUpdates: options.observeUpdates === true, sha256: hash(Buffer.from(script)) }))
    },
    failUpdate(value) { failUpdate = value },
    async context(originIndex = 0) {
      const profile = persistent ? await mkdtemp(join(tmpdir(), "novadeck-cutover-webkit-")) : undefined
      let context
      try {
        context = persistent
          ? await webkit.launchPersistentContext(profile, { headless: true, serviceWorkers: "allow" })
          : await browser.newContext({ serviceWorkers: "allow" })
      } catch (error) {
        if (profile) await rm(profile, { recursive: true, force: true })
        throw error
      }
      contexts.set(context, profile)
      if (process.env.CUTOVER_TRACE === "1") context.on("page", (tab) => {
        tab.on("pageerror", (error) => console.log(JSON.stringify({ event: "pageerror", url: tab.url(), message: error.message, stack: error.stack })))
        tab.on("console", (message) => console.log(JSON.stringify({ event: "pageconsole", url: tab.url(), message: message.text() })))
        tab.on("framenavigated", (frame) => {
          if (frame === tab.mainFrame()) console.log(JSON.stringify({ event: "navigation", url: frame.url() }))
        })
      })
      const page = await context.newPage()
      await page.goto(origins[originIndex])
      return { context, page, close: () => closeContext(context) }
    },
    async close() {
      await Promise.all([...contexts.keys()].map(closeContext))
      await browser?.close()
      await Promise.all(servers.map((server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))))
    },
  }
}

export const register = (page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/app/", updateViaCache: "none" })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker activation timed out")), 10_000)
    const active = () => {
      if (registration.active?.state === "activated") { clearTimeout(timer); resolve() }
    }
    registration.addEventListener("updatefound", () => registration.installing?.addEventListener("statechange", active))
    registration.installing?.addEventListener("statechange", active)
    registration.waiting?.addEventListener("statechange", active)
    active()
  })
})

export const ask = (page, message) => page.evaluate(async (message) => {
  const registration = await navigator.serviceWorker.getRegistration("/app/")
  if (!registration?.active) throw new Error("no active worker")
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => reject(new Error(`worker message timed out ${message.type}`)), 10_000)
    channel.port1.onmessage = ({ data }) => { clearTimeout(timer); resolve(data) }
    registration.active.postMessage(message, [channel.port2])
  })
}, message)

export const cacheBuild = (page, build) => page.evaluate(async ({ id, bodies }) => {
  const cache = await caches.open(`nd-build-${id}`)
  for (const [path, bytes] of Object.entries(bodies)) await cache.put(`/app/${path}`, new Response(new Uint8Array(bytes)))
}, build)

export const activate = async (page, build, legacy = false) => {
  await cacheBuild(page, build)
  return ask(page, { type: "activate", id: build.id, manifest: build.manifest, ...(legacy ? {} : { signed: build.signed }), mode: "single", boundSlot: null })
}

export const read = (page, path = "/app/assets/worker.js") => page.evaluate(async (path) => {
  const response = await fetch(path)
  return { status: response.status, text: await response.text(), headers: Object.fromEntries(response.headers) }
}, path)

export const replaceFile = (page, id, path = "assets/worker.js") => page.evaluate(async ({ id, path }) => {
  const cache = await caches.open(`nd-build-${id}`)
  await cache.put(`/app/${path}`, new Response("FORGED CACHE BYTES"))
}, { id, path })

export const update = (page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration("/app/")
  const installed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker update timed out")), 25_000)
    registration.addEventListener("updatefound", () => {
      const next = registration.installing
      next.addEventListener("statechange", () => {
        if (next.state === "activated") { clearTimeout(timer); resolve() }
        if (next.state === "redundant") { clearTimeout(timer); reject(new Error("worker update failed")) }
      })
    }, { once: true })
  })
  await registration.update()
  await installed
})

export const stopWorker = async (context, page) => {
  const session = await context.newCDPSession(page)
  await session.send("ServiceWorker.enable")
  await session.send("ServiceWorker.stopAllWorkers")
  await session.detach()
}


export const writeIdentity = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open("cutover-identity", 1)
  request.onupgradeneeded = () => request.result.createObjectStore("identity")
  request.onerror = () => reject(request.error)
  request.onsuccess = () => {
    const db = request.result
    const transaction = db.transaction("identity", "readwrite")
    transaction.objectStore("identity").put({ pin: "test-pin", deviceKey: "test-device-key" }, "paired")
    transaction.oncomplete = () => { db.close(); resolve() }
  }
}))

export const readIdentity = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open("cutover-identity", 1)
  request.onerror = () => reject(request.error)
  request.onsuccess = () => {
    const db = request.result
    const read = db.transaction("identity").objectStore("identity").get("paired")
    read.onsuccess = () => { db.close(); resolve(read.result) }
  }
}))
