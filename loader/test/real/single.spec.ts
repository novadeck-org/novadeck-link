// SPDX-License-Identifier: GPL-3.0-or-later
// The single layout end to end: an owner-mode relay on one plain origin, bound to the first host
// it admits, and a second computer taking the binding over by rebind.
import { expect, test, type Page } from "@playwright/test"
import { randomBytes } from "node:crypto"
// @ts-expect-error: plain JS modules.
import { appBuild } from "../stub/server.mjs"
// @ts-expect-error: plain JS modules.
import { startHost } from "./host.mjs"
// @ts-expect-error: plain JS modules.
import { startRelay } from "./relay.mjs"

const port = Number(process.env["RELAY_PORT"] ?? 8788)
const origin = `http://localhost:${port}`
const secret = randomBytes(32).toString("base64url")

let relay: { stop: () => Promise<void>; output: () => string }
test.beforeAll(async () => {
  relay = await startRelay({ port, layout: "single", secret })
})
test.afterAll(async () => {
  await relay?.stop()
})

const expectApp = async (page: Page, label: string) => {
  await page.waitForURL(/\/app\/$/)
  await expect(page.locator("#app")).toHaveText(`App running ${label}`)
}

test("pairs with the bound computer, and is cleared when the relay is rebound", async ({ page }) => {
  test.setTimeout(150_000)
  const first = await startHost({ relay: origin, originOf: () => origin, build: appBuild("first"), secret })
  try {
    await page.goto(first.invite().link)
    await expectApp(page, "first")
  } finally {
    await first.stop()
  }
  // A second computer of the same owner takes the relay over ("Use this relay for this computer").
  // The relay takes a rebind only in a later minute than the binding's (relay/src/slot.ts).
  await new Promise((resolve) => setTimeout(resolve, 61_000 - (Date.now() % 60_000)))
  const second = await startHost({ relay: origin, originOf: () => origin, build: appBuild("second"), secret, rebind: { expected: first.slot } })
  try {
    await page.reload()
    // The worker sees the new binding, the loader clears the old computer's data: scan again.
    await expect(page.locator("main")).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
    await page.goto(second.invite().link)
    await expectApp(page, "second")
  } finally {
    await second.stop()
  }
})
