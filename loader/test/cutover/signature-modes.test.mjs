// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { policy } from "../signed/fixture.mjs"
import { activate, ask, fixture, register, start, update } from "./harness.mjs"

const browsers = (process.env.CUTOVER_BROWSERS ?? "chromium").split(",")
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])
const otherKey = { id: "other", jwk: await crypto.subtle.exportKey("jwk", pair.publicKey) }

const classification = (page, id, forged) => page.evaluate(async ({ id, forged }) => {
  const cache = await caches.open("nd-loader-state")
  const response = await cache.match("/__nd/state")
  const state = await response.json()
  if (forged !== undefined) {
    state.builds[id].signed = forged
    await cache.put("/__nd/state", new Response(JSON.stringify(state)))
  }
  return state.builds[id]?.signed
}, { id, forged })

for (const browser of browsers) describe(`signature classification in the ${browser} worker`, { concurrency: false }, () => {
  let relay, page, close
  before(async () => { relay = await start(browser) })
  after(async () => { await relay?.close() })
  beforeEach(async () => {
    const opened = await relay.context()
    page = opened.page
    close = opened.close
  })
  afterEach(async () => { await close?.() })

  test("any activates an unmatched signature and recomputes classification as keys change", async () => {
    const rules = await policy("any")
    const build = await fixture()
    await relay.source({ ...rules, keys: [] })
    await register(page)
    assert.deepEqual(await ask(page, { type: "preflight", signed: build.signed }), { type: "ok", id: build.id })
    assert.equal((await activate(page, build)).type, "activated")
    assert.equal(await classification(page, build.id), false)
    await classification(page, build.id, true)
    assert.equal((await ask(page, { type: "status" })).state.current, build.id)
    assert.equal(await classification(page, build.id), false)

    await relay.source({ ...rules, revision: 2, mode: "release" })
    await update(page)
    assert.equal((await ask(page, { type: "status" })).state.current, build.id)
    assert.equal(await classification(page, build.id), true)
    await classification(page, build.id, false)
    await ask(page, { type: "status" })
    assert.equal(await classification(page, build.id), true)

    await relay.source({ ...rules, revision: 3, keys: [] })
    await update(page)
    assert.equal((await ask(page, { type: "status" })).state.current, build.id)
    assert.equal(await classification(page, build.id), false)
    await classification(page, build.id, true)
    await relay.source({ ...rules, revision: 4, mode: "release", keys: [] })
    await update(page)
    assert.equal((await ask(page, { type: "status" })).state.current, null)
    assert.equal(await classification(page, build.id), undefined)
  })

  for (const mode of ["release", ["other"]]) {
    test(`${JSON.stringify(mode)} refuses an unmatched signature in preflight and activation`, async () => {
      const rules = await policy(mode)
      await relay.source({ ...rules, keys: [otherKey] })
      await register(page)
      const build = await fixture()
      assert.deepEqual(await ask(page, { type: "preflight", signed: build.signed }), { type: "refused", reason: "policy" })
      assert.deepEqual(await activate(page, build), { type: "refused", reason: "policy" })
      assert.equal((await ask(page, { type: "status" })).state.current, null)
    })
  }
})
