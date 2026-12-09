// SPDX-License-Identifier: GPL-3.0-or-later
// The loader end to end: the real `/client.js` in the browser, the Node relay serving the loader
// and splicing, and a host on the channel library's host role answering bootstrap.
import { expect, test, type Page } from "@playwright/test"
import { randomBytes } from "node:crypto"
// @ts-expect-error: plain JS modules.
import { appBuild } from "../stub/server.mjs"
// @ts-expect-error: plain JS modules.
import { startHost } from "./host.mjs"
// @ts-expect-error: plain JS modules.
import { startRelay } from "./relay.mjs"

type Host = {
  slot: string
  origin: string
  hostKey: string
  state: { build: unknown; devices: Map<string, unknown>; codes: Set<string> }
  invite: () => { code: string; link: string }
  leave: () => Promise<void>
  back: () => Promise<void>
  revoke: (id: string) => void
  stop: () => Promise<void>
}

let relay: { port: number; stop: () => Promise<void>; output: () => string }
let host: Host
test.beforeAll(async () => {
  relay = await startRelay()
  const { port } = relay
  host = await startHost({ relay: `http://localhost:${port}`, originOf: (slot: string) => `http://${slot}.localhost:${port}`, build: appBuild("build-1") })
})
test.afterAll(async () => {
  await host?.stop()
  await relay?.stop()
})
test.beforeEach(async () => {
  host.state.build = appBuild("build-1")
})

const screen = (page: Page) => page.locator("main")
const expectApp = async (page: Page, label = "build-1") => {
  await page.waitForURL(/\/app\/$/)
  await expect(page.locator("#app")).toHaveText(`App running ${label}`)
}

test("pairs from the QR link and loads the app over the channel", async ({ page }) => {
  await page.goto(host.invite().link)
  await expectApp(page)
  expect(host.state.devices.size).toBeGreaterThan(0)
  const app = await page.evaluate(() => (window as unknown as { __app: { controlled: boolean; api: number } }).__app)
  expect(app.controlled).toBe(true)
  expect(app.api).toBe(1)
  // A new build on the computer reaches the next visit.
  host.state.build = appBuild("build-2")
  await page.goto(`${host.origin}/`)
  await expectApp(page, "build-2")
})

test("an old pin and a QR for the same slot with another host key: refused, pin kept", async ({ page }) => {
  await page.goto(host.invite().link)
  await expectApp(page)
  const other = randomBytes(32).toString("base64url")
  await page.goto(`${host.origin}/#t1.${other}.${host.invite().code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "wrong-computer")
  await page.goto(`${host.origin}/`)
  await expectApp(page)
})

test("a new slot's pin is written only after the handshake succeeds", async ({ page }) => {
  // A wrong host key never gets past the relay's knock: nothing is pinned.
  const wrong = randomBytes(32).toString("base64url")
  await page.goto(`${host.origin}/#t1.${wrong}.${host.invite().code}`)
  // The relay refuses its knock, which says only that the link's key isn't this computer's: the
  // phone asks for a new QR code rather than retry the same link. (A wrong-knock close may come as
  // not-this-relay once the client maps it so; that screen offers a new QR code too.)
  await expect(screen(page)).toHaveAttribute("data-screen", /^(scan|not-this-relay)$/, { timeout: 20_000 })
  await expect(page.getByRole("button", { name: /Scan a QR code|Pair with a new QR code/ })).toBeVisible()
  // So the right link still pairs.
  await page.goto(host.invite().link)
  await expectApp(page)
})

test("a spent code asks for a new one", async ({ page }) => {
  const { code } = host.invite()
  host.state.codes.delete(code)
  await page.goto(`${host.origin}/#t1.${host.hostKey}.${code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  await expect(screen(page)).toContainText("already used or has expired")
})

test("waits for the computer, then pairs when it's back", async ({ page }) => {
  const { link } = host.invite()
  await host.leave()
  try {
    await page.goto(link)
    await expect(screen(page)).toHaveAttribute("data-screen", "waiting", { timeout: 20_000 })
    expect(page.url()).toBe(`${host.origin}/`)
  } finally {
    await host.back()
  }
  await expectApp(page)
})

test("a paired phone opens its cached build while the computer is away", async ({ page }) => {
  await page.goto(host.invite().link)
  await expectApp(page)
  await host.leave()
  try {
    await page.goto(`${host.origin}/`)
    await expectApp(page)
  } finally {
    await host.back()
  }
})

test("a removed phone is asked to pair again", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  await page.goto(host.invite().link)
  await expectApp(page)
  const id = [...host.state.devices.keys()].find((key) => !before.has(key))!
  host.revoke(id)
  await page.goto(`${host.origin}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
})

test("the relay serves the loader's files and frames with their headers", async ({ request }) => {
  const page = await request.get(`${host.origin}/`)
  expect(page.headers()["content-security-policy"]).toContain("frame-ancestors 'none'")
  const version = await (await request.get(`${host.origin}/version`)).json()
  expect(version.channels).toEqual([1])
  expect((await request.get(`${host.origin}/app/`, { maxRedirects: 0 })).headers()["location"]).toBe("/?from=app")
})
