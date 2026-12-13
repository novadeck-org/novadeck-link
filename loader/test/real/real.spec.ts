// SPDX-License-Identifier: GPL-3.0-or-later
// The loader end to end: the real `/client.js` in the browser, the Node relay serving the loader
// and splicing, and a host on the channel library's host role answering bootstrap.
import { expect, test, type Page } from "../steady.ts"
import { b64u, generateHostKey } from "@novadeck/link-client/host"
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
  keys: { slotKey: ReturnType<typeof import("@novadeck/link-client/host").generateSlotKey> }
  state: { build: unknown; devices: Map<string, unknown>; codes: Set<string>; loseAnswer: boolean; dropHellos: number }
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
  host.state.loseAnswer = false
  host.state.dropHellos = 0
})

const screen = (page: Page) => page.locator("main")
/** Opens a pairing link for a computer this browser has never met and taps Connect, as a person
 *  would: nothing goes to the computer before that tap. */
const follow = async (page: Page, link: string) => {
  await page.goto(link)
  await expect(screen(page)).toHaveAttribute("data-screen", "connect", { timeout: 20_000 })
  await page.getByRole("button", { name: "Connect" }).click()
}
const expectApp = async (page: Page, label = "build-1") => {
  await page.waitForURL(/\/app\/$/)
  await expect(page.locator("#app")).toHaveText(`App running ${label}`)
}

/** The device keys the real client keeps on this origin, and whether the slot's key is pinned. */
const kept = (page: Page): Promise<{ devices: { id: string; state: string }[]; pins: number }> =>
  page.evaluate(async () => {
    // Opening a database that isn't there would make an empty one, which the client can't use.
    if (!(await indexedDB.databases()).some((each) => each.name === "novadeck-link")) return { devices: [], pins: 0 }
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("novadeck-link")
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction(["devices", "pins"])
        const devices = tx.objectStore("devices").getAll()
        const pins = tx.objectStore("pins").count()
        tx.oncomplete = () => {
          db.close()
          resolve({ devices: (devices.result as { id: string; state: string }[]).map(({ id, state }) => ({ id, state })), pins: pins.result })
        }
      }
    })
  })

/** The page's address as a shell holding it would see it: the path and what `replaceState` set. */
const address = (page: Page) => {
  const url = new URL(page.url())
  return `${url.pathname}${url.search}`
}
/** Every address the page takes from here on, in order. */
const addresses = (page: Page): string[] => {
  const seen: string[] = []
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return
    const url = new URL(frame.url())
    seen.push(`${url.pathname}${url.search}`)
  })
  return seen
}

const newDevices = (before: Set<string>) => [...host.state.devices.keys()].filter((id) => !before.has(id))

// The pairing transitions (the mobile app's M1 list) a browser can go through.
test("a sign-in whose answer was lost: the next open, with no link, settles it as the same device", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  host.state.loseAnswer = true
  await follow(page, host.invite().link)
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 20_000 })
  const [registered] = newDevices(before)
  expect(registered, "the computer registered the key").toBeTruthy()
  expect(await kept(page)).toEqual({ devices: [{ id: registered, state: "pending" }], pins: 1 })
  expect(address(page), "nothing definite yet").toBe("/")
  // The page is closed and opened again, as the app does: no fragment, no second invite.
  const seen = addresses(page)
  await page.goto(`${host.origin}/`)
  await expectApp(page)
  expect(seen.indexOf("/?paired")).toBeGreaterThan(-1)
  expect(seen.indexOf("/?paired")).toBeLessThan(seen.indexOf("/app/"))
  expect(seen).not.toContain("/?unpaired")
  expect(newDevices(before), "one device on the computer, the original").toEqual([registered])
  expect((await kept(page)).devices).toEqual([{ id: registered, state: "active" }])
})

test("a pending key and a new link whose code is no good: the key is asked about first, and the phone is paired as that device", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  host.state.loseAnswer = true
  await follow(page, host.invite().link)
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 20_000 })
  const [registered] = newDevices(before)
  expect(await kept(page)).toEqual({ devices: [{ id: registered, state: "pending" }], pins: 1 })
  // Spending this code before checking the earlier key could falsely mark
  // a phone unpaired even though the computer holds its key.
  const spent = host.invite().code
  host.state.codes.delete(spent)
  const seen = addresses(page)
  await page.goto(`${host.origin}/#t1.${host.hostKey}.${spent}`)
  await expectApp(page)
  expect(seen).toContain("/?paired")
  expect(seen).not.toContain("/?unpaired")
  expect(newDevices(before), "the same device, and no second one").toEqual([registered])
})

test("a connection lost while settling keeps the pending key: the open after that recovers the same device", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  host.state.loseAnswer = true
  await follow(page, host.invite().link)
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 20_000 })
  const [registered] = newDevices(before)
  // The first recovery is cut off before the computer's answer.
  host.state.dropHellos = 1
  await page.goto(`${host.origin}/`)
  await expect.poll(() => host.state.dropHellos, { timeout: 20_000 }).toBe(0)
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 20_000 })
  expect(address(page), "a dropped connection is nothing definite").toBe("/")
  expect(await kept(page)).toEqual({ devices: [{ id: registered, state: "pending" }], pins: 1 })
  // The second recovers it.
  await page.goto(`${host.origin}/`)
  await expectApp(page)
  expect(newDevices(before)).toEqual([registered])
  expect((await kept(page)).devices).toEqual([{ id: registered, state: "active" }])
})

test("a pin that can't be written: the code isn't spent, and the computer registers nothing", async ({ page, browser, steady }) => {
  const before = new Set(host.state.devices.keys())
  const { link, code } = host.invite()
  // The pin's write fails, as on a full disk: only that one.
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
      if (this.name === "pins") throw new DOMException("The quota has been exceeded.", "QuotaExceededError")
      return put.apply(this, args)
    }
  })
  await follow(page, link)
  await expect(screen(page)).toHaveAttribute("data-screen", "storage", { timeout: 20_000 })
  expect(address(page), "a storage error is nothing definite").toBe("/")
  expect(host.state.codes.has(code), "the code is still good").toBe(true)
  expect(newDevices(before)).toEqual([])
  expect(await kept(page), "no key is left behind without a pin").toEqual({ devices: [], pins: 0 })
  // So the same link still pairs, on a phone whose storage works.
  const other = await browser.newContext()
  try {
    const second = steady(await other.newPage())
    await follow(second, link)
    await expectApp(second)
  } finally {
    await other.close()
  }
  expect(newDevices(before)).toHaveLength(1)
})

test("a failed pairing again on a paired phone leaves it as it was", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  await follow(page, host.invite().link)
  await expectApp(page)
  const [registered] = newDevices(before)
  const { code } = host.invite()
  host.state.codes.delete(code)
  await page.goto(`${host.origin}/#t1.${host.hostKey}.${code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  expect(address(page), "still paired").toBe("/?paired")
  expect(await kept(page)).toEqual({ devices: [{ id: registered, state: "active" }], pins: 1 })
  await page.goto(`${host.origin}/`)
  await expectApp(page)
  expect(newDevices(before)).toEqual([registered])
})

test("an expired code ends in `/?unpaired`, with no key kept", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  const { code } = host.invite()
  host.state.codes.delete(code)
  await follow(page, `${host.origin}/#t1.${host.hostKey}.${code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  expect(address(page)).toBe("/?unpaired")
  expect((await kept(page)).devices).toEqual([])
  expect(newDevices(before)).toEqual([])
})

test("a pending key the computer signed out meanwhile: the next open says `/?unpaired` and drops it", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  host.state.loseAnswer = true
  await follow(page, host.invite().link)
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 20_000 })
  const [registered] = newDevices(before)
  host.revoke(registered!)
  await page.goto(`${host.origin}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  await expect(screen(page)).toContainText("Your computer signed this phone out.")
  await expect(screen(page)).not.toContainText("This phone was removed.")
  expect(address(page)).toBe("/?unpaired")
  expect(await kept(page)).toEqual({ devices: [], pins: 1 })
})

test("opened with no link on a phone that holds nothing: `/?unpaired`; a reload of that address works", async ({ page }) => {
  const requests: string[] = []
  page.on("request", r => requests.push(new URL(r.url()).pathname))
  await page.goto(`${host.origin}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  expect(address(page)).toBe("/?unpaired")
  await page.reload()
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  expect(requests.filter(path => ["/loader/recovery.js", "/loader/qr.js", "/loader/failover.js"].includes(path))).toEqual([])
})

test("a visit to a pairing link with no tap opens no connection: the code isn't spent, and nothing is kept", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  const { link, code } = host.invite()
  const sockets: string[] = []
  page.on("websocket", (socket) => sockets.push(socket.url()))
  await page.goto(link)
  await expect(screen(page)).toHaveAttribute("data-screen", "connect", { timeout: 20_000 })
  // Left alone, as a link preview or a crawler leaves it.
  await page.waitForTimeout(3000)
  await expect(screen(page)).toHaveAttribute("data-screen", "connect")
  expect(sockets, "not even a knock").toEqual([])
  expect(host.state.codes.has(code), "the code is unspent").toBe(true)
  expect(newDevices(before)).toEqual([])
  expect(await kept(page)).toEqual({ devices: [], pins: 0 })
  expect(new URL(page.url()).hash, "the code isn't left in the address").toBe("")
  expect(address(page), "and nothing is said of pairing yet").toBe("/")
  // The tap is what pairs.
  await page.getByRole("button", { name: "Connect" }).click()
  await expectApp(page)
  expect(newDevices(before)).toHaveLength(1)
})

test("a store that can't be read is neither known nor unknown: storage recovery, and no connection", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  const { link, code } = host.invite()
  const sockets: string[] = []
  page.on("websocket", (socket) => sockets.push(socket.url()))
  await page.addInitScript(() => {
    IDBFactory.prototype.open = () => {
      throw new DOMException("The operation is insecure.", "SecurityError")
    }
  })
  await page.goto(link)
  await expect(screen(page)).toHaveAttribute("data-screen", "storage", { timeout: 20_000 })
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(screen(page)).toHaveAttribute("data-screen", "storage")
  await page.waitForTimeout(1500)
  expect(sockets).toEqual([])
  expect(host.state.codes.has(code)).toBe(true)
  expect(newDevices(before)).toEqual([])
  expect(address(page)).toBe("/")
})

test("a signed 4002 during a build offers pairing after the client retires the device", async ({ page }) => {
  await follow(page, host.invite().link)
  await expectApp(page)
  const [device] = (await kept(page)).devices
  // Revoke after hello so the computer closes an authenticated connection.
  // A refusal at hello would take the phone straight to the scanner.
  const build = appBuild("build-2")
  host.state.build = {
    ...build,
    get manifest() {
      host.revoke(device!.id)
      return build.manifest
    },
  }
  await page.goto(`${host.origin}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "unpaired", { timeout: 20_000 })
  expect(await kept(page)).toEqual({ devices: [], pins: 1 })
  await expect(screen(page).locator("p:not(.detail)")).toHaveText(["Make a new QR code on your computer and scan it."])
  await expect(screen(page).getByRole("heading")).toHaveText("Pair this phone again")
})

test("a computer this phone has pinned isn't asked about again", async ({ page }) => {
  await follow(page, host.invite().link)
  await expectApp(page)
  const [id] = (await kept(page)).devices.map((each) => each.id)
  host.revoke(id!)
  await page.goto(`${host.origin}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  // The pin was read, so this link pairs with no tap.
  await page.goto(host.invite().link)
  await expectApp(page)
})

test.describe("in the Novadeck app", () => {
  test.use({ userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0 Mobile Safari/537.36 NovadeckApp/1" })

  const installBridge = (page: Page, style: "android" | "ios", answer = "1 authorized") =>
    page.addInitScript(({ style, answer }) => {
      const messages: string[] = []
      const bridge = {
        onmessage: null as null | ((event: MessageEvent) => void),
        postMessage(message: string) {
          messages.push(message)
          document.documentElement.setAttribute("data-messages", JSON.stringify(messages))
          const reply = message === "1 signOut" ? answer : "1 ok"
          if (style === "ios") return Promise.resolve(reply)
          this.onmessage?.(new MessageEvent("message", { data: reply }))
        },
      }
      if (style === "android") Object.assign(window, { novadeck: bridge })
      else Object.defineProperty(window, "webkit", { value: { messageHandlers: { novadeck: bridge } } })
    }, { style, answer })
  const messages = (page: Page, ...expected: string[]) =>
    expect(page.locator("html")).toHaveAttribute("data-messages", JSON.stringify(expected))
  const pairInApp = async (page: Page) => {
    await page.goto(host.origin + "/?add#t1." + host.hostKey + "." + host.invite().code)
    await expectApp(page)
    return (await kept(page)).devices[0]!.id
  }

  test("native shell receives Pair and Unpair without the page deleting anything", async ({ page }) => {
    await installBridge(page, "android")
    await page.goto(host.origin)
    await page.getByRole("button", { name: "Pair", exact: true }).click()
    await page.getByRole("button", { name: "Unpair", exact: true }).click()
    await messages(page, "1 pair", "1 unpair")
    await expect(page.locator("textarea")).toHaveCount(0)
  })

  test("native shell gets a cold-start revocation from the pinned host", async ({ page }) => {
    await installBridge(page, "ios")
    const id = await pairInApp(page)
    host.revoke(id)
    await page.goto(host.origin)
    await messages(page, "1 signedOut revoked")
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect((await kept(page)).devices).toEqual([])
    await page.getByRole("button", { name: "Pair", exact: true }).click()
    await messages(page, "1 signedOut revoked", "1 pair")
  })

  for (const style of ["android", "ios"] as const) {
    test("native shell authorizes sign-out once via " + style, async ({ page }) => {
      await installBridge(page, style)
      const id = await pairInApp(page)
      expect(await page.evaluate(async () => {
        const path = "/client.js"
        const client = await import(path)
        return [client.requestPair(), client.requestUnpair()]
      })).toEqual([true, true])
      await messages(page, "1 pair", "1 unpair")
      expect((await kept(page)).devices[0]?.id).toBe(id)
      await page.goto(host.origin + "/?signOut")
      await messages(page, "1 signOut", "1 told")
      expect(address(page)).toBe("/?signOut")
      expect(host.state.devices.get(id)).toMatchObject({ revoked: true })
      expect((await kept(page)).devices).toEqual([])
    })
  }

  test("native shell refusal keeps the key and never imports the guest", async ({ page }) => {
    await installBridge(page, "android", "1 ok")
    const id = await pairInApp(page)
    const paths: string[] = []
    page.on("request", request => paths.push(new URL(request.url()).pathname))
    await page.goto(host.origin + "/?signOut")
    await expect(screen(page)).toHaveAttribute("data-screen", "sign-out-failed")
    await messages(page, "1 signOut")
    expect(paths).not.toContain("/client.js")
    expect((await kept(page)).devices[0]?.id).toBe(id)
    await page.getByRole("link", { name: "Back to Novadeck" }).click()
    await expectApp(page)
  })

  test("native shell gets empty only when the authorized view has no key or warning", async ({ page }) => {
    await installBridge(page, "ios")
    await page.goto(host.origin + "/?signOut")
    await messages(page, "1 signOut", "1 empty")
  })

  test("native shell keeps the warning for an unresolved attempt without a key", async ({ page }) => {
    await installBridge(page, "ios")
    await pairInApp(page)
    await page.evaluate(async () => {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("novadeck-link")
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction(["pins", "devices"], "readwrite")
          tx.objectStore("devices").clear()
          const pin = tx.objectStore("pins").openCursor()
          pin.onsuccess = () => pin.result!.update({ ...pin.result!.value, warnings: ["AAAAAAAAAAAAAAAAAAAAAA"] })
          tx.oncomplete = () => { db.close(); resolve() }
          tx.onabort = () => reject(tx.error)
        }
        request.onerror = () => reject(request.error)
      })
    })
    await page.goto(host.origin + "/?signOut")
    await messages(page, "1 signOut", "1 unconfirmed")
  })

  test("the app's own Add (`?add`, on the view's first load) pairs with no tap", async ({ page }) => {
    const before = new Set(host.state.devices.keys())
    await page.goto(`${host.origin}/?add#t1.${host.hostKey}.${host.invite().code}`)
    await expectApp(page)
    expect(newDevices(before)).toHaveLength(1)
  })

  test("a later navigation in that view is asked, `?add` or not, and spends nothing", async ({ page }) => {
    const before = new Set(host.state.devices.keys())
    const first = host.invite()
    const second = host.invite()
    await host.leave()
    try {
      // The first load uses the waiver, and waits: the computer is away, so nothing is pinned.
      await page.goto(`${host.origin}/?add#t1.${host.hostKey}.${first.code}`)
      await expect(screen(page)).toHaveAttribute("data-screen", "waiting", { timeout: 20_000 })
      await page.goto(`${host.origin}/?add#t1.${host.hostKey}.${second.code}`)
      await expect(screen(page)).toHaveAttribute("data-screen", "connect", { timeout: 20_000 })
    } finally {
      await host.back()
    }
    await page.waitForTimeout(2000)
    await expect(screen(page)).toHaveAttribute("data-screen", "connect")
    expect([host.state.codes.has(first.code), host.state.codes.has(second.code)]).toEqual([true, true])
    expect(newDevices(before)).toEqual([])
  })
})

test("pairs from the QR link and loads the app over the channel", async ({ page }) => {
  await follow(page, host.invite().link)
  await expectApp(page)
  expect(host.state.devices.size).toBeGreaterThan(0)
  const app = await page.evaluate(() => (window as unknown as { __app: { controlled: boolean; api: number } }).__app)
  expect(app.controlled).toBe(true)
  expect(app.api).toBe(2)
  // A new build on the computer reaches the next visit.
  host.state.build = appBuild("build-2")
  await page.goto(`${host.origin}/`)
  await expectApp(page, "build-2")
})

test("an old pin and a QR for the same slot with another host key: refused, pin kept", async ({ page }) => {
  await follow(page, host.invite().link)
  await expectApp(page)
  const other = b64u(generateHostKey().publicKey)
  await page.goto(`${host.origin}/#t1.${other}.${host.invite().code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "wrong-computer")
  await expect(page.getByRole("button", { name: "Forget this phone’s pairing" })).toHaveCount(0)
  await page.goto(`${host.origin}/`)
  await expectApp(page)
})

test("a second tab can retry after sign-out but cannot forget an admitted pin on mismatch", async ({ page, context }) => {
  await follow(page, host.invite().link)
  await expectApp(page)
  // Hold discovery after the guest has written its sign-out fence and taken the lock.
  await page.evaluate(async slot => {
    const path = "/client.js"
    const guest = await (await import(path)).openGuest({ slot })
    const original = window.fetch
    await new Promise<void>((resolve, reject) => {
      window.fetch = (...args) => new Promise<Response>(resume => {
        window.fetch = original
        Object.assign(window, { resumeSignOut: () => resume(original(...args)) })
        resolve()
      })
      Object.assign(window, { signingOut: guest.signOut().catch(reject) })
    })
  }, host.slot)
  const other = await context.newPage()
  await other.goto(host.origin)
  await expect(screen(other)).toHaveAttribute("data-screen", "unresolved")
  await expect(screen(other)).toContainText("Another tab is signing this phone out")
  expect(await page.evaluate(() => {
    const held = window as unknown as { resumeSignOut(): void; signingOut: Promise<{ told: boolean }> }
    held.resumeSignOut()
    return held.signingOut
  })).toEqual({ told: true })
  await other.getByRole("button", { name: "Try again" }).click()
  await expect(screen(other)).toHaveAttribute("data-screen", "scan")
  await other.goto(`${host.origin}/#t1.${b64u(generateHostKey().publicKey)}.${host.invite().code}`)
  await expect(screen(other)).toHaveAttribute("data-screen", "wrong-computer")
  await expect(other.getByRole("button", { name: "Forget this phone’s pairing" })).toHaveCount(0)
  expect(await kept(other)).toEqual({ devices: [], pins: 1 })
})

test("a removed machine’s QR cannot reset the signed-out phone", async ({ page }) => {
  const dropped = generateHostKey().publicKey
  const issuer = await startHost({ relay: `http://localhost:${relay.port}`, pool: true,
    originOf: (slot: string) => `http://${slot}.localhost:${relay.port}`, build: appBuild("pooled") })
  try {
    issuer.state.drop = [dropped]
    await follow(page, issuer.invite().link)
    await expectApp(page, "pooled")
    expect(await page.evaluate(async (slot: string) => {
      const path = "/client.js"
      const guest = await (await import(path)).openGuest({ slot })
      return guest.signOut()
    }, issuer.slot)).toEqual({ told: true })
    await page.goto(`${issuer.origin}/#t1.${b64u(dropped)}.${issuer.invite().code}`)
    await expect(screen(page)).toContainText("This computer was removed from your Novadeck")
    await expect(page.getByRole("button", { name: "Forget this phone’s pairing" })).toHaveCount(0)
    expect(await kept(page)).toEqual({ devices: [], pins: 1 })
  } finally { await issuer.stop() }
})

test("a noncanonical host key never reaches the relay or the storage recovery screen", async ({ page }) => {
  const sockets: string[] = []
  page.on("websocket", socket => sockets.push(socket.url()))
  const wrong = b64u(new Uint8Array(32).fill(255))
  await page.goto(`${host.origin}/#t1.${wrong}.${host.invite().code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  expect(sockets).toEqual([])
  expect(await kept(page)).toEqual({ devices: [], pins: 0 })
})

test("a new slot's pin is written only after the handshake succeeds", async ({ page }) => {
  const wrong = b64u(generateHostKey().publicKey)
  await follow(page, `${host.origin}/#t1.${wrong}.${host.invite().code}`)
  // A named open waits for its exact key even while another host is online.
  await expect(screen(page)).toHaveAttribute("data-screen", "waiting")
  expect(await kept(page)).toEqual({ devices: [], pins: 0 })
  await page.getByRole("button", { name: "Cancel" }).click()
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  await expect(page.getByRole("button", { name: /Scan a QR code|Pair with a new QR code/ })).toBeVisible()
  expect(await kept(page)).toEqual({ devices: [], pins: 0 })
  // So the right link still pairs.
  await follow(page, host.invite().link)
  await expectApp(page)
})

test("a spent code asks for a new one", async ({ page }) => {
  const { code } = host.invite()
  host.state.codes.delete(code)
  await follow(page, `${host.origin}/#t1.${host.hostKey}.${code}`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan", { timeout: 20_000 })
  await expect(screen(page)).toContainText("already used or has expired")
})

test("waits for the computer, then pairs when it's back", async ({ page }) => {
  const { link } = host.invite()
  await host.leave()
  try {
    await follow(page, link)
    await expect(screen(page)).toHaveAttribute("data-screen", "waiting", { timeout: 20_000 })
    expect(page.url()).toBe(`${host.origin}/`)
  } finally {
    await host.back()
  }
  await expectApp(page)
})

test("a paired phone opens its cached build while the computer is away", async ({ page }) => {
  await follow(page, host.invite().link)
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
  await follow(page, host.invite().link)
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
  expect(version.channels).toEqual([2])
  expect((await request.get(`${host.origin}/app/`, { maxRedirects: 0 })).headers()["location"]).toBe("/?from=app")
})

test("resetting an uncertain pairing keeps the pin and warns again on reload", async ({ page }) => {
  const before = new Set(host.state.devices.keys())
  host.state.loseAnswer = true
  const seen = addresses(page)
  await follow(page, host.invite().link)
  await page.getByRole("button", { name: "Pair again", exact: true }).click()
  await expect(screen(page)).toContainText("Resetting here won’t revoke it")
  await expect(page.getByRole("button", { name: "Keep trying" })).toBeVisible()
  await page.getByRole("button", { name: "Reset this attempt" }).click()
  await expect(screen(page)).toHaveAttribute("data-screen", "unconfirmed")
  await page.reload()
  await expect(screen(page)).toHaveAttribute("data-screen", "unconfirmed")
  await page.getByRole("button", { name: "I understand" }).click()
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  expect(seen).not.toContain("/?unpaired")
  expect(await kept(page)).toEqual({ devices: [], pins: 1 })
  expect(newDevices(before)).toHaveLength(1)
  await page.goto(host.invite().link)
  await expectApp(page)
  expect(newDevices(before)).toHaveLength(2)
})

test("initial channel 2 pin on a host control, before an app receives its build", async ({ page }) => {
  const pooled = await startHost({ relay: `http://localhost:${relay.port}`,
    originOf: (slot: string) => `http://${slot}.localhost:${relay.port}`, build: appBuild("pooled"), pool: true })
  try {
    const paths: string[] = []
    page.on("request", r => paths.push(new URL(r.url()).pathname))
    await follow(page, pooled.invite().link)
    await expectApp(page, "pooled")
    expect(paths).not.toContain("/loader/recovery.js")
    expect(paths).not.toContain("/loader/failover.js")
    expect(paths).not.toContain("/loader/rebind.js")
    const record = await page.evaluate(async slot => {
      const path = "/client.js"
      const client = await import(path)
      return (await client.openGuest({ slot })).hosts()
    }, pooled.slot)
    expect(record).toEqual([{ hostId: pooled.knock, runnerId: pooled.runnerId }])
  } finally { await pooled.stop() }
})

test("a channel 2 issuer can revoke a pending key after a lost reply", async ({ page }) => {
  const issuer = await startHost({ relay: `http://localhost:${relay.port}`,
    originOf: (slot: string) => `http://${slot}.localhost:${relay.port}`, build: appBuild("pooled"), pool: true })
  try {
    issuer.state.loseAnswer = true
    await follow(page, issuer.invite().link)
    await expect(screen(page)).toHaveAttribute("data-screen", "pending")
    issuer.revoke([...issuer.state.devices.keys()][0])
    await page.reload()
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(address(page)).toBe("/?unpaired")
    expect(await kept(page)).toEqual({ devices: [], pins: 1 })
  } finally { await issuer.stop() }
})

test("selects another enrolled machine after the first refuses the build or goes offline", async ({ page }) => {
  const common = { relay: `http://localhost:${relay.port}`, pool: true,
    originOf: (slot: string) => `http://${slot}.localhost:${relay.port}` }
  const a = await startHost({ ...common, build: appBuild("first") })
  let b
  try {
    b = await startHost({ ...common, slotKey: a.keys.slotKey, build: appBuild("second") })
    a.state.peers.push({ hostKey: b.keys.hostKey.publicKey, runnerId: b.runnerId })
    await follow(page, a.invite().link)
    await expectApp(page, "first")
    const saved = await kept(page)
    b.state.devices = new Map(a.state.devices)
    // A now has no usable build. The next visit must load the lazy module
    // and try B with a new bootstrap, still using the same phone key.
    const paths: string[] = []
    page.on("request", r => paths.push(new URL(r.url()).pathname))
    a.state.build = { manifest: appBuild("unavailable").manifest, files: {} }
    await page.goto(a.origin)
    await expectApp(page, "second")
    expect(paths).toContain("/loader/failover.js")
    expect(b.state.fileRequests.length).toBeGreaterThan(0)
    await a.leave()
    b.state.build = appBuild("only-b")
    await page.goto(a.origin)
    await expectApp(page, "only-b")
    expect(await kept(page)).toEqual(saved)
  } finally {
    await b?.stop()
    await a.stop()
  }
})

test("an old runner asks for an update without spending the code", async ({ page }) => {
  const old = await startHost({ relay: `http://localhost:${relay.port}`, pool: false,
    originOf: (slot: string) => `http://${slot}.localhost:${relay.port}`, build: appBuild("old") })
  try {
    const { code, link } = old.invite()
    await follow(page, link)
    await expect(screen(page)).toHaveAttribute("data-screen", "host-update")
    await expect(screen(page)).toContainText("Update Novadeck on this computer")
    expect(old.state.codes.has(code)).toBe(true)
    expect(await kept(page)).toEqual({ devices: [], pins: 0 })
  } finally { await old.stop() }
})

test("an expired QR leaves no device, so another machine can pair after a new tap", async ({ page }) => {
  const invite = host.invite()
  host.state.codes.delete(invite.code)
  await follow(page, invite.link)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  const peer = await startHost({ relay: `http://localhost:${relay.port}`, slotKey: host.keys.slotKey,
    originOf: (slot: string) => `http://${slot}.localhost:${relay.port}`, build: appBuild("fresh-qr") })
  try {
    await follow(page, peer.invite().link)
    await expectApp(page, "fresh-qr")
    expect(peer.state.devices.size).toBe(1)
  } finally { await peer.stop() }
})
