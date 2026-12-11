// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { hash, policy, readVector } from "../signed/fixture.mjs"
import { activate, ask, cacheBuild, fixture, oldFixture, read, readIdentity, register, replaceFile, start, stopWorker, update, variantFixture, writeIdentity } from "./harness.mjs"

const browsers = (process.env.CUTOVER_BROWSERS ?? "chromium").split(",")
const identity = { pin: "test-pin", deviceKey: "test-device-key" }

for (const browserName of browsers) describe(`production worker cutover on ${browserName}`, { concurrency: false }, () => {
  let relay, context, page, build, closeContext
  before(async () => { relay = await start(browserName) })
  after(async () => { await relay?.close() })
  beforeEach(async () => {
    relay.failUpdate(false)
    await relay.source(await policy("any"))
    const opened = await relay.context()
    context = opened.context
    page = opened.page
    closeContext = opened.close
    build = await fixture()
  })
  afterEach(async () => { await closeContext?.() })

  const app = async () => {
    const tab = await context.newPage()
    await tab.goto(`${relay.origin}/app/`)
    assert.equal(new URL(tab.url()).pathname, "/app/")
    return tab
  }

  const tamperedRead = async (tab) => {
    const response = await read(tab)
    assert.equal(response.status, 500)
    assert.equal(response.text, "This build changed after it was checked.")
    assert.equal((await ask(page, { type: "status" })).state.current, null)
  }

  const replaced = async (tab) => {
    try {
      await tab.waitForEvent("framenavigated", {
        predicate: (frame) => frame === tab.mainFrame() && new URL(frame.url()).pathname.startsWith("/app/"),
      })
    } catch (error) {
      const failure = await tab.evaluate(() => globalThis.bridgeFailure).catch(() => undefined)
      console.log(JSON.stringify({ case: "document replacement failure", url: tab.url(), failure }))
      throw error
    }
    await tab.waitForLoadState("domcontentloaded")
    assert.equal(await tab.evaluate(() => globalThis.documentMarker), undefined)
  }

  test("clean install preflights, activates and serves exact signed bytes with narrowing CSP", async () => {
    await register(page)
    assert.deepEqual(await ask(page, { type: "preflight", signed: build.signed }), { type: "ok", id: build.id })
    assert.deepEqual(await activate(page, build), { type: "activated", id: build.id })
    const tab = await app()
    const response = await read(tab)
    assert.equal(response.status, 200)
    assert.equal(response.text, Buffer.from(build.bodies["assets/worker.js"]).toString())
    assert.equal((await read(tab, "/app/unlisted.js")).status, 404)
    const document = await read(tab, "/app/index.html")
    assert.match(document.headers["content-security-policy"], /form-action 'none'; frame-ancestors 'none'/)
    assert.ok(document.headers["content-security-policy"].includes(relay.origin))
  })

  test("the shared vector's replies, headers and body digests agree on both origins", async () => {
    const expected = JSON.parse(await readVector("expected.json"))
    await relay.source(await policy("release"))
    for (const [index, slot] of expected.responses.entries()) {
      const local = index === 0 ? { context, page } : await relay.context(index)
      try {
        const origin = relay.origins[index]
        const mapOrigin = (value) => value
          .replaceAll(slot.origin, origin)
          .replaceAll(slot.origin.replace("https:", "wss:"), origin.replace("http:", "ws:"))
        await register(local.page)
        assert.deepEqual(await ask(local.page, { type: "preflight", signed: build.signed }), slot.preflight)
        assert.deepEqual(await activate(local.page, build), slot.activation)
        await local.page.goto(`${origin}/app/`)
        for (const file of slot.files) {
          const response = await read(local.page, file.path)
          assert.equal(response.status, file.status)
          assert.equal(hash(Buffer.from(response.text)), file.sha256)
          for (const [header, value] of Object.entries(file.headers))
            assert.equal(response.headers[header], mapOrigin(value), `${slot.origin} ${file.path} ${header}`)
        }
      } finally { if (index !== 0) await local.close() }
    }
  })

  test("same live worker refuses a cache entry replaced between two reads", async () => {
    await register(page)
    assert.equal((await activate(page, build)).type, "activated")
    const tab = await app()
    assert.equal((await read(tab)).status, 200)
    await replaceFile(page, build.id)
    await tamperedRead(tab)
  })

  test("cold worker re-verifies kept envelopes and hashes replaced file bytes", async (t) => {
    if (browserName !== "chromium") return t.skip("Worker termination uses Chromium CDP")
    await register(page)
    await activate(page, build)
    const tab = await app()
    assert.equal((await read(tab)).status, 200)
    await stopWorker(context, page)
    await replaceFile(page, build.id)
    await tamperedRead(tab)
  })

  test("activation on a fresh worker repeats checks after preflight", async (t) => {
    if (browserName !== "chromium") return t.skip("Worker termination uses Chromium CDP")
    await register(page)
    assert.equal((await ask(page, { type: "preflight", signed: build.signed })).type, "ok")
    await cacheBuild(page, build)
    await stopWorker(context, page)
    assert.deepEqual(await activate(page, build), { type: "activated", id: build.id })
    const tab = await app()
    assert.equal((await read(tab)).status, 200)
  })

  test("cold direct navigation rejects a forged kept envelope and preserves IndexedDB", async (t) => {
    if (browserName !== "chromium") return t.skip("Worker termination uses Chromium CDP")
    await relay.source(await policy("release"))
    await register(page)
    await activate(page, build)
    await writeIdentity(page)
    await page.evaluate(async (id) => {
      const cache = await caches.open("nd-loader-state")
      const state = await (await cache.match("/__nd/state")).json()
      state.builds[id].envelope.signature = btoa(String.fromCharCode(...new Uint8Array(64)))
      await cache.put("/__nd/state", new Response(JSON.stringify(state)))
    }, build.id)
    await stopWorker(context, page)
    const tab = await context.newPage()
    await tab.goto(`${relay.origin}/app/`)
    assert.equal(new URL(tab.url()).pathname, "/")
    assert.equal((await ask(page, { type: "status" })).state.current, null)
    assert.deepEqual(await readIdentity(page), identity)
  })

  test("forged or stale activation and altered signed bytes are refused", async () => {
    await relay.source(await policy("release"))
    await register(page)
    const corrupted = { ...build.signed, signature: Buffer.alloc(64).toString("base64") }
    assert.equal((await ask(page, { type: "preflight", signed: corrupted })).type, "refused")
    await cacheBuild(page, build)
    assert.equal((await ask(page, { type: "activate", ...build, id: "f".repeat(64), mode: "single", boundSlot: null })).type, "refused")
    assert.equal((await ask(page, { type: "activate", ...build, signed: corrupted, mode: "single", boundSlot: null })).type, "refused")
    assert.equal((await ask(page, { type: "status" })).state.current, null)
  })

  test("revoked builds and builds below the floor fail preflight and activation", async () => {
    for (const tightening of [{ revoked: [build.id] }, { floor: "1.2.4" }]) {
      await relay.source({ ...await policy("release"), revision: tightening.floor ? 3 : 2, ...tightening })
      if (!(await page.evaluate(() => navigator.serviceWorker.getRegistration("/app/")))) await register(page)
      else await update(page)
      assert.equal((await ask(page, { type: "preflight", signed: build.signed })).type, "refused")
      assert.equal((await activate(page, build)).type, "refused")
    }
  })

  test("unsigned any-to-release cutover navigates two tabs, refuses a lazy chunk and keeps identity", async () => {
    build = await fixture(false)
    await register(page)
    await writeIdentity(page)
    assert.equal((await activate(page, build)).type, "activated")
    const first = await app()
    const second = await app()
    assert.equal((await read(second)).status, 200)
    const firstMoved = first.waitForURL((url) => url.pathname === "/" && url.searchParams.get("from") === "policy")
    const secondMoved = second.waitForURL((url) => url.pathname === "/" && url.searchParams.get("from") === "policy")
    await relay.source({ ...await policy("release"), revision: 2 })
    await update(page)
    await Promise.all([firstMoved, secondMoved])
    assert.equal((await ask(page, { type: "status" })).state.current, null)
    assert.deepEqual(await readIdentity(page), identity)
    const navigation = await first.goto(`${relay.origin}/app/assets/worker.js`)
    assert.ok(!((await navigation.text()).includes("self.onmessage")))
    assert.equal(new URL(first.url()).pathname, "/")
  })

  test("qualifying tabs replace their document and retain signed build and lazy chunks under a new policy", async () => {
    await register(page)
    await activate(page, build)
    const first = await app()
    const second = await app()
    await first.evaluate(() => { globalThis.documentMarker = "old-first-document" })
    await second.evaluate(() => { globalThis.documentMarker = "old-second-document" })
    const replacements = [replaced(first), replaced(second)]
    await relay.source({ ...await policy("release"), revision: 2 })
    await update(page)
    await Promise.all(replacements)
    assert.equal(new URL(first.url()).pathname, "/app/")
    assert.equal(new URL(second.url()).pathname, "/app/")
    assert.equal((await read(second)).status, 200)
    assert.equal((await ask(page, { type: "status" })).state.revision, 2)
  })

  test("a transient state-cache miss preserves both tabs' selections and the older tab's route", async () => {
    await register(page)
    await activate(page, build)
    const older = await app()
    await older.goto(`${relay.origin}/app/history?view=terminal#pane`)
    const newerBuild = await variantFixture()
    assert.equal((await activate(page, newerBuild)).type, "activated")
    const current = await app()
    assert.equal((await older.locator("body").textContent()).trim(), "Probe S")
    assert.match(await current.locator("body").textContent(), /second build/)
    await older.evaluate(() => { globalThis.documentMarker = "older-selection-document" })
    await current.evaluate(() => { globalThis.documentMarker = "current-selection-document" })
    const replacements = [replaced(older), replaced(current)]
    await relay.source({ ...await policy("release"), revision: 2 }, { missFirstStateRead: true })
    await update(page)
    await Promise.all(replacements)
    assert.equal(new URL(older.url()).pathname, "/app/history")
    assert.equal(new URL(older.url()).searchParams.get("view"), "terminal")
    assert.equal(new URL(older.url()).hash, "#pane")
    assert.equal((await older.locator("body").textContent()).trim(), "Probe S")
    assert.match(await current.locator("body").textContent(), /second build/)
    assert.equal((await read(older)).text, Buffer.from(build.bodies["assets/worker.js"]).toString())
    assert.equal((await read(current)).text, Buffer.from(newerBuild.bodies["assets/worker.js"]).toString())
    assert.equal((await ask(page, { type: "status" })).state.current, newerBuild.id)
  })

  test("a forged cached client mapping cannot keep an unsigned document loaded across release adoption", async () => {
    const unsigned = await variantFixture()
    delete unsigned.signed.signature
    await register(page)
    assert.equal((await activate(page, unsigned)).type, "activated")
    const tab = await app()
    assert.match(await tab.locator("body").textContent(), /second build/)
    await tab.evaluate(() => { globalThis.documentMarker = "unsigned-document" })
    assert.equal((await activate(page, build)).type, "activated")
    await page.evaluate(async ({ unsignedId, signedId }) => {
      const cache = await caches.open("nd-loader-state")
      const state = await (await cache.match("/__nd/state")).json()
      for (const id of Object.keys(state.clients)) if (state.clients[id] === unsignedId) state.clients[id] = signedId
      await cache.put("/__nd/state", new Response(JSON.stringify(state)))
    }, { unsignedId: unsigned.id, signedId: build.id })
    const replacement = replaced(tab)
    await relay.source({ ...await policy("release"), revision: 2 })
    await update(page)
    await replacement
    assert.equal((await tab.locator("body").textContent()).trim(), "Probe S")
    assert.equal((await read(tab)).text, Buffer.from(build.bodies["assets/worker.js"]).toString())
  })

  test("an online navigation failure leaves the old document while disqualified bytes are refused, then recovers", async () => {
    await register(page)
    await activate(page, build)
    const tab = await app()
    await tab.evaluate(() => { globalThis.documentMarker = "already-loaded-document" })
    const failed = tab.waitForEvent("requestfailed", {
      predicate: (request) => request.isNavigationRequest() && new URL(request.url()).searchParams.get("from") === "policy",
    })
    const abort = (route) => route.abort("aborted")
    await context.route("**/?from=policy*", abort)
    await relay.source({ ...await policy("release"), revision: 2, floor: "1.2.4" })
    await update(page)
    await failed
    assert.equal(new URL(tab.url()).pathname, "/app/")
    assert.equal(await tab.evaluate(() => globalThis.documentMarker), "already-loaded-document")
    assert.equal((await read(tab)).status, 403)
    assert.equal((await ask(page, { type: "status" })).state.current, null)
    await context.unroute("**/?from=policy*", abort)
    await tab.reload()
    assert.equal(new URL(tab.url()).pathname, "/")
    assert.equal(await tab.evaluate(() => globalThis.documentMarker), undefined)
  })

  test("a stalled navigation is bounded while another window progresses and the stalled tab can recover", { timeout: 30_000 }, async () => {
    await register(page)
    await activate(page, build)
    const free = await app()
    const stalled = await app()
    await stalled.evaluate(() => { globalThis.documentMarker = "stalled-old-document" })
    const held = []
    let sawBlocked
    const blocked = new Promise((resolve) => { sawBlocked = resolve })
    const holdOne = async (route) => {
      if (route.request().frame() === stalled.mainFrame()) {
        held.push(route)
        sawBlocked()
      } else await route.continue()
    }
    await context.route("**/?from=policy*", holdOne)
    const freeMoved = free.waitForURL((url) => url.pathname === "/" && url.searchParams.get("from") === "policy")
    await relay.source({ ...await policy("release"), revision: 2, floor: "1.2.4" })
    let activated = false
    const adopted = update(page).then(() => { activated = true })
    await Promise.all([blocked, freeMoved])
    console.log(JSON.stringify({ case: "stalled navigation", phase: "other window progressed" }))
    assert.equal(activated, false)
    await adopted
    console.log(JSON.stringify({ case: "stalled navigation", phase: "activation finished" }))
    assert.equal(held.length, 1)
    assert.equal(new URL(stalled.url()).pathname, "/app/")
    // Playwright waits for an outstanding navigation before evaluating the old document.
    // Abort the held request after proving activation completed independently of it.
    for (const route of held) await route.abort("aborted")
    await context.unroute("**/?from=policy*", holdOne)
    assert.equal(await stalled.evaluate(() => globalThis.documentMarker), "stalled-old-document")
    console.log(JSON.stringify({ case: "stalled navigation", phase: "old document observed" }))
    assert.equal((await read(stalled)).status, 403)
    await stalled.reload()
    assert.equal(new URL(stalled.url()).pathname, "/")
    assert.equal(await stalled.evaluate(() => globalThis.documentMarker), undefined)
  })

  test("pending activation is re-authorised against the newly active policy", async () => {
    build = await fixture(false)
    await register(page)
    assert.equal((await ask(page, { type: "preflight", signed: build.signed })).type, "ok")
    await cacheBuild(page, build)
    await relay.source({ ...await policy("release"), revision: 2 })
    await update(page)
    assert.equal((await activate(page, build)).type, "refused")
  })

  test("an open tab's chunk fetch triggers policy update after five minutes", async (t) => {
    if (browserName !== "chromium") return t.skip("Worker clock control uses Chromium's service-worker handle")
    await register(page)
    await activate(page, build)
    const tab = await app()
    assert.equal((await read(tab)).status, 200)
    const worker = context.serviceWorkers().find((worker) => new URL(worker.url()).pathname === "/sw.js")
    assert.ok(worker)
    await relay.source({ ...await policy("release"), revision: 2, floor: "1.2.4" })
    await worker.evaluate(() => {
      const later = performance.now() + 301_000
      performance.now = () => later
    })
    const moved = tab.waitForURL((url) => url.pathname === "/" && url.searchParams.get("from") === "policy")
    try { await read(tab) }
    catch (error) { assert.match(error.message, /Execution context was destroyed|navigation/) }
    await moved
    const status = await ask(page, { type: "status" })
    assert.equal(status.state.revision, 2)
    assert.equal(status.state.current, null)
  })

  test("a fresh global checks on its first app activity, coalesces in flight and throttles while alive", { timeout: 30_000 }, async (t) => {
    if (browserName !== "chromium") return t.skip("Fresh global and worker clock control use Chromium CDP")
    await relay.source(await policy("any"), { observeUpdates: true })
    await register(page)
    await activate(page, build)
    const tab = await app()
    assert.equal((await read(tab)).status, 200)
    const previous = context.serviceWorkers()[0]
    const previousGlobal = await previous.evaluate(() => updateObserver.global)
    assert.equal(await previous.evaluate(() => updateObserver.calls), 1)
    await previous.evaluate(() => updateObserver.finish())
    await stopWorker(context, page)
    assert.equal((await read(tab)).status, 200)
    const worker = context.serviceWorkers()[0]
    assert.notEqual(await worker.evaluate(() => updateObserver.global), previousGlobal)
    assert.equal(await worker.evaluate(() => updateObserver.calls), 1)
    await worker.evaluate(() => {
      const afterInterval = performance.now() + 301_000
      performance.now = () => afterInterval
    })
    await Promise.all([read(tab), read(tab), ask(page, { type: "status" })])
    assert.equal(await worker.evaluate(() => updateObserver.calls), 1)
    await worker.evaluate(() => updateObserver.finish())
    await worker.evaluate(() => { performance.now = updateObserver.clock })
    await Promise.all([read(tab), read(tab), ask(page, { type: "status" })])
    assert.equal(await worker.evaluate(() => updateObserver.calls), 1)
  })

  test("the original format-1 worker serves while update fails, then cutover replaces handler-free documents", async () => {
    build = await oldFixture()
    await relay.source(await policy("any"), { legacy: true })
    await register(page)
    await writeIdentity(page)
    assert.equal((await activate(page, build, true)).type, "activated")
    const first = await app()
    const second = await app()
    relay.failUpdate(true)
    await assert.rejects(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration("/app/")).update()))
    for (let visit = 0; visit < 2; visit++) {
      const response = await first.goto(`${relay.origin}/app/`)
      assert.equal(response.status(), 200)
      assert.match(await response.text(), /Probe S/)
    }
    await context.setOffline(true)
    assert.equal((await read(second)).status, 200)
    await context.setOffline(false)
    assert.equal((await read(second)).status, 200)
    assert.deepEqual(await readIdentity(page), identity)
    const firstMoved = first.waitForURL((url) => url.pathname === "/" && url.searchParams.get("from") === "policy")
    const secondMoved = second.waitForURL((url) => url.pathname === "/" && url.searchParams.get("from") === "policy")
    relay.failUpdate(false)
    await relay.source({ ...await policy("release"), revision: 2 })
    await update(page)
    await Promise.all([firstMoved, secondMoved])
    assert.equal((await ask(page, { type: "status" })).state.current, null)
    assert.deepEqual(await readIdentity(page), identity)
    await first.goto(`${relay.origin}/app/`)
    assert.equal(new URL(first.url()).pathname, "/")
  })
})
