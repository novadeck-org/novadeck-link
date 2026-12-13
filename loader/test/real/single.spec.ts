// SPDX-License-Identifier: GPL-3.0-or-later
// The single layout end to end: an owner-mode relay on one plain origin, bound to the first host
// it admits, and a second computer taking the binding over by rebind.
import { expect, test, type Page } from "../steady.ts"
import { randomBytes } from "node:crypto"
// @ts-expect-error: plain JS modules.
import { appBuild } from "../stub/server.mjs"
// @ts-expect-error: plain JS modules.
import { startHost } from "./host.mjs"
// @ts-expect-error: plain JS modules.
import { startRelay } from "./relay.mjs"

const secret = randomBytes(32).toString("base64url")

let relay: { port: number; stop: () => Promise<void>; output: () => string }
let origin: string
test.beforeAll(async () => {
  relay = await startRelay({ layout: "single", secret })
  origin = `http://localhost:${relay.port}`
})
test.afterAll(async () => {
  await relay?.stop()
})

/** Opens a pairing link and taps Connect: nothing goes to a computer this browser hasn't met
 *  before that tap. */
const follow = async (page: Page, link: string) => {
  await page.goto(link)
  await expect(page.locator("main")).toHaveAttribute("data-screen", "connect", { timeout: 20_000 })
  await page.getByRole("button", { name: "Connect" }).click()
}

const expectApp = async (page: Page, label: string) => {
  await page.waitForURL(/\/app\/$/)
  await expect(page.locator("#app")).toHaveText(`App running ${label}`)
}

test("pairs with the bound computer, and is cleared when the relay is rebound", async ({ page }) => {
  const first = await startHost({ relay: origin, originOf: () => origin, build: appBuild("first"), secret })
  try {
    await follow(page, first.invite().link)
    await expectApp(page, "first")
  } finally {
    await first.stop()
  }
  // A second computer of the same owner takes the relay over ("Use this relay for this computer"),
  // in the same minute: a fresh admission nonce is enough (contract 1 draft 3).
  const second = await startHost({ relay: origin, originOf: () => origin, build: appBuild("second"), secret, rebind: { expected: first.slot } })
  try {
    await page.reload()
    // The worker sees the new binding, the loader clears the old computer's data: scan again.
    await expect(page.locator("main")).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
    await follow(page, second.invite().link)
    await expectApp(page, "second")
  } finally {
    await second.stop()
  }
})

test.describe("native shell on a single-origin relay", () => {
  test.use({ userAgent: "NovadeckApp/1" })
  test("authorized sign-out uses the bound slot", async ({ page }) => {
    const single = await startRelay({ layout: "single", secret })
    const url = "http://localhost:" + single.port
    const host = await startHost({ relay: url, originOf: () => url, build: appBuild("single"), secret })
    try {
      await page.addInitScript(() => {
        Object.assign(window, { novadeck: {
          onmessage: null as null | ((event: MessageEvent) => void),
          postMessage(text: string) {
            document.documentElement.setAttribute("data-request", text)
            this.onmessage?.(new MessageEvent("message", { data: text === "1 signOut" ? "1 authorized" : "1 ok" }))
          },
        } })
      })
      await follow(page, host.invite().link)
      await expectApp(page, "single")
      await page.goto(url + "/?signOut")
      await expect(page.locator("html")).toHaveAttribute("data-request", "1 told")
      expect([...host.state.devices.values()][0]).toMatchObject({ revoked: true })
    } finally {
      await host.stop()
      await single.stop()
    }
  })
})
