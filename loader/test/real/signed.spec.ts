// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from "@playwright/test"
// @ts-expect-error: plain JS test fixtures
import { startHost } from "./host.mjs"
// @ts-expect-error: plain JS test fixtures
import { startRelay } from "./relay.mjs"
// @ts-expect-error: shared signer vector
import { hash, policy, readVector } from "../signed/fixture.mjs"

/** Opens a pairing link for a computer this browser has never met and taps Connect: nothing goes
 *  to the computer before that tap. */
const follow = async (page: Page, link: string) => {
  await page.goto(link)
  await expect(page.locator("main")).toHaveAttribute("data-screen", "connect", { timeout: 20_000 })
  await page.getByRole("button", { name: "Connect" }).click()
}

for (const [mode, sign, accepted] of [
  ["release", true, true], ["release", false, false], ["any", false, true],
] as const) {
  test(`${mode} relay, ${sign ? "signed release" : "unsigned source"} through the real client`, async ({ page }) => {
    const relay = await startRelay({ policy: JSON.stringify(await policy(mode)) })
    try {
      const statement = await readVector("build.statement")
      const manifest = await readVector("build.manifest")
      const parsed = JSON.parse(manifest)
      const files: Record<string, { bytes: Uint8Array }> = {}
      for (const { path, file } of parsed.files) files[path] = { bytes: await readVector(`web/${file}`) }
      const signed = { statement, manifest, ...(sign && { signature: await readVector("build.sig") }) }
      const host = await startHost({
        relay: `http://localhost:${relay.port}`,
        originOf: (slot: string) => `http://${slot}.localhost:${relay.port}`,
        build: { manifest: parsed, files },
        signed,
      })
      try {
        await follow(page, host.invite().link)
        if (accepted) {
          await page.waitForURL(/\/app\/$/)
          await expect(page.locator("body")).toHaveText("Probe S")
          const calls = host.state.fileRequests as { path: string; buildId: string }[]
          expect(calls.map(call => call.path).sort()).toEqual(Object.keys(files).sort())
          expect(calls.every(call => call.buildId === hash(statement))).toBe(true)
        } else {
          await expect(page.locator("main")).toHaveAttribute("data-screen", "build-refused")
          expect(host.state.fileRequests).toEqual([])
          const pairedId = [...host.state.devices.keys()]
          signed.signature = await readVector("build.sig")
          await page.getByRole("button", { name: "Try again" }).click()
          await page.waitForURL(/\/app\/$/)
          await expect(page.locator("body")).toHaveText("Probe S")
          expect([...host.state.devices.keys()]).toEqual(pairedId)
        }
        expect(host.state.devices.size).toBe(1)
      } finally { await host.stop() }
    } finally { await relay.stop() }
  })
}

// These cases model a returning paired browser with durable Cache Storage. Playwright
// creates and removes a fresh profile when the persistent context's directory is empty.
const pairedBrowser = test.extend({
  context: async ({ playwright, browserName }, use) => {
    const context = await playwright[browserName].launchPersistentContext("")
    try { await use(context) } finally { await context.close() }
  },
})

for (const [title, alreadySigned, removeKey] of [
  ["a policy cutover keeps the paired device through refusal and host update", false, false],
  ["a policy cutover replaces a qualifying document and resumes its route", true, false],
  ["removing a signing key refuses its previously installed release for the paired device", true, true],
] as const) {
  pairedBrowser(title, async ({ page, context }) => {
    const rules = await policy("any")
    let relay = await startRelay({ policy: JSON.stringify(rules) })
    let host
    try {
      const signed = {
        statement: await readVector("build.statement"),
        manifest: await readVector("build.manifest"),
        signature: alreadySigned ? await readVector("build.sig") : undefined as Uint8Array | undefined,
      }
      const manifest = JSON.parse(signed.manifest)
      const files: Record<string, { bytes: Uint8Array }> = {}
      for (const { path, file } of manifest.files) files[path] = { bytes: await readVector(`web/${file}`) }
      const port = relay.port
      host = await startHost({
        relay: `http://localhost:${port}`, originOf: (slot: string) => `http://${slot}.localhost:${port}`,
        build: { manifest, files }, signed,
      })
      await follow(page, host.invite().link)
      await expect(page.locator("body")).toHaveText("Probe S")
      if (alreadySigned && !removeKey) {
        await page.goto(`${host.origin}/app/work?view=one#active`)
        await expect(page.locator("body")).toHaveText("Probe S")
        await page.evaluate(() => { document.body.dataset.beforeAdoption = "yes" })
      }
      const paired = [...host.state.devices.keys()]
      expect(paired).toHaveLength(1)
      const helper = await context.newPage()
      await helper.goto(`${host.origin}/loader/icon.svg`)
      const filesBeforeCutover = host.state.fileRequests.length
      await host.leave()
      await relay.stop()
      relay = await startRelay({ port, policy: JSON.stringify({ ...rules, mode: "release", revision: 2, keys: removeKey ? [] : rules.keys }) })
      await host.back()
      await helper.evaluate(async () => { await (await navigator.serviceWorker.getRegistration("/app/"))!.update() })
      if (alreadySigned && !removeKey) {
        await expect(page.locator("body")).toHaveText("Probe S")
        await expect(page.locator("body[data-before-adoption]")).toHaveCount(0, { timeout: 15_000 })
        await expect(page).toHaveURL(url => url.pathname === "/app/work" && url.searchParams.get("view") === "one" && url.hash === "#active")
        await expect(page.locator("body")).toHaveText("Probe S")
      } else {
        await expect(page.locator("main")).toHaveAttribute("data-screen", "build-refused", { timeout: 15_000 })
        await expect(page.getByRole("button", { name: "Open the last version" })).toHaveCount(0)
        expect(host.state.fileRequests).toHaveLength(filesBeforeCutover)
        if (!removeKey) {
          signed.signature = await readVector("build.sig")
          await page.getByRole("button", { name: "Try again" }).click()
          await expect(page.locator("body")).toHaveText("Probe S")
        }
      }
      expect([...host.state.devices.keys()]).toEqual(paired)
    } finally {
      await host?.stop()
      await relay.stop()
    }
  })
}
