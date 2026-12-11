// SPDX-License-Identifier: GPL-3.0-or-later
// The loader in real browsers, against the stub relay and host (test/stub/server.mjs) and the
// stub client. Run `pnpm test:e2e`, which builds with `--stub` first.
import { expect, test, type Page } from "@playwright/test"
// @ts-expect-error: plain JS module.
import { appBuild, hostKeyA, hostKeyB, slotA, slotB, startStub } from "../stub/server.mjs"

type Stub = {
  state: Record<string, unknown> & { requests: string[] }
  seenSince: (since: number) => { at: number; what: string; local: string; path?: string }[]
  port: number
  loader: { viewerFrames: string[] }
  code: () => string
  origin: (slot?: string | null) => string
  close: () => Promise<void>
}

let stub: Stub
test.beforeAll(async () => {
  stub = await startStub()
})
test.afterAll(async () => {
  await stub.close()
})
// A failed test shows what reached the stub while it ran: a page load that hangs with nothing here
// never reached it.
let started = 0
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return
  const seen = stub.seenSince(started).map((each) => ({ ...each, at: each.at - started }))
  console.log(`stub saw, ms from the test's start (${testInfo.title}):\n${JSON.stringify(seen, null, 1)}`)
  await testInfo.attach("stub-seen", { body: JSON.stringify(seen, null, 2), contentType: "application/json" })
})
test.beforeEach(() => {
  started = Date.now()
  Object.assign(stub.state, {
    layout: "wildcard",
    slot: null,
    configured: true,
    drained: false,
    versionDown: false,
    hostHere: true,
    hostKey: hostKeyA,
    unreadable: false,
    close: undefined,
    channels: undefined,
    filesDown: false,
    loseAnswer: false,
    dropHellos: 0,
    build: appBuild("build-1"),
    requests: [],
  })
})

const screen = (page: Page) => page.locator("main")
const linkFor = (origin: string, key: string, code: string) => `${origin}/#t1.${key}.${code}`

const expectApp = async (page: Page, label = "build-1") => {
  await page.waitForURL(/\/app\/$/)
  await expect(page.locator("#app")).toHaveText(`App running ${label}`)
}

/** What the client keeps in its database (the stub's own layout): the device and the pins. */
const clientRecords = (page: Page): Promise<string[]> =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const request = indexedDB.open("novadeck-link")
        request.onupgradeneeded = () => request.result.createObjectStore("kv")
        request.onsuccess = () => {
          const db = request.result
          if (!db.objectStoreNames.contains("kv")) return resolve([])
          const keys = db.transaction("kv").objectStore("kv").getAllKeys()
          keys.onsuccess = () => {
            resolve((keys.result as IDBValidKey[]).map(String))
            db.close()
          }
        }
      }),
  )

const pairA = async (page: Page, origin = stub.origin(slotA)) => {
  await page.goto(linkFor(origin, hostKeyA, stub.code()))
  await expectApp(page)
}

test("pairs from the link and opens the app through the service worker", async ({ page }) => {
  await pairA(page)
  const app = await page.evaluate(() => (window as unknown as { __app: Record<string, unknown> }).__app)
  expect(app["controlled"]).toBe(true)
  expect(app["api"]).toBe(1)
  const headers = app["headers"] as Record<string, string>
  expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'")
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin")
  expect(headers["set-cookie"]).toBeUndefined()
  // The app came from the worker's cache: the relay never saw /app/.
  expect(stub.state.requests.filter((path) => path.startsWith("/app/"))).toEqual([])
  await page.reload()
  await expectApp(page)
  expect(stub.state.requests.filter((path) => path.startsWith("/app/"))).toEqual([])
})

test("the footer says what whoever runs the relay could do, not only that it can't read", async ({ page }) => {
  stub.state.hostHere = false
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(page.locator("footer")).toContainText("But it serves this page, so whoever runs it could change the page and use this phone's access to your computer, terminals included.")
})

test("clears the fragment at once", async ({ page }) => {
  stub.state.hostHere = false
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "waiting")
  expect(page.url()).toBe(`${stub.origin(slotA)}/`)
  stub.state.hostHere = true
  await expectApp(page)
})

test("a spent code asks for a new one", async ({ page }) => {
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, "SPENTCODE0000000"))
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  await expect(screen(page)).toContainText("already used or has expired")
})

test("a link with another host key for a pinned slot is refused, and the pin holds", async ({ page }) => {
  await pairA(page)
  stub.state.hostKey = hostKeyB
  await page.goto(linkFor(stub.origin(slotA), hostKeyB, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "wrong-computer")
  stub.state.hostKey = hostKeyA
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page)
})

test("a failed handshake leaves a new slot unpinned, and asks for a new QR code rather than retry the link", async ({ page }) => {
  await page.goto(linkFor(stub.origin(slotB), hostKeyB, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  await expect(screen(page)).toContainText("doesn't match your computer")
  await page.goto(linkFor(stub.origin(slotB), hostKeyA, stub.code()))
  await expectApp(page)
})

test("a QR code from an earlier setup of the computer asks for a new one, pinning nothing", async ({ page }) => {
  stub.state.unreadable = true
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  await expect(screen(page)).toContainText("doesn't match your computer")
  stub.state.unreadable = false
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expectApp(page)
})

test("a handshake a paired phone can't check changes nothing: no pair-again, the key and pin stay", async ({ page }) => {
  await pairA(page)
  const before = await clientRecords(page)
  stub.state.unreadable = true
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "not-checked")
  await expect(page.getByRole("button", { name: "Pair again" })).toHaveCount(0)
  expect(await clientRecords(page)).toEqual(before)
  stub.state.unreadable = false
  await page.getByRole("button", { name: "Try again" }).click()
  await expectApp(page)
})

test("a new QR code starts from the relay's /version again, keeping the key and pin", async ({ page }) => {
  await pairA(page)
  stub.state.unreadable = true
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "not-checked")
  stub.state.unreadable = false
  stub.state.requests = []
  await page.getByRole("button", { name: "Pair with a new QR code" }).click()
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  expect(stub.state.requests).toContain("/version")
  expect(await clientRecords(page)).toEqual(expect.arrayContaining(["device", `pin:${slotA}`]))
})

test("a relay's unknown-phone close deletes nothing: Try again asks the computer, which still knows the phone", async ({ page }) => {
  await pairA(page)
  const before = await clientRecords(page)
  expect(before).toEqual(expect.arrayContaining(["device", `pin:${slotA}`]))
  stub.state.close = { code: 4002, reason: "unknown-phone", advice: "unpaired" }
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "unknown-phone")
  expect(await clientRecords(page)).toEqual(before)
  stub.state.close = undefined
  await page.getByRole("button", { name: "Try again" }).click()
  await expectApp(page)
  expect(await clientRecords(page)).toEqual(before)
})

test("a relay's unknown-phone close offers a new QR code without forgetting the pin", async ({ page }) => {
  await pairA(page)
  stub.state.close = { code: 4002, reason: "unknown-phone", advice: "unpaired" }
  await page.goto(`${stub.origin(slotA)}/`)
  await page.getByRole("button", { name: "Pair with a new QR code" }).click()
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  expect(await clientRecords(page)).toEqual(expect.arrayContaining(["device", `pin:${slotA}`]))
})

test("the computer's own refusal drops the key but keeps the pin", async ({ page }) => {
  await pairA(page)
  ;(stub.state.devices as Set<string>).clear()
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  expect(await clientRecords(page)).toEqual([`pin:${slotA}`])
  // The pin still refuses another key for this slot.
  await page.goto(linkFor(stub.origin(slotA), hostKeyB, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "wrong-computer")
})

test("a paired phone opens its cached build when the computer is away", async ({ page }) => {
  await pairA(page)
  stub.state.hostHere = false
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page)
})

test("a new build lands for new pages while an open one keeps its own", async ({ page, context }) => {
  await pairA(page)
  stub.state.build = appBuild("build-2")
  const other = await context.newPage()
  await other.goto(`${stub.origin(slotA)}/`)
  await expectApp(other, "build-2")
  expect(await page.evaluate(() => fetch("./asset.txt").then((r) => r.text()))).toBe("build-1")
  await page.reload()
  await expectApp(page, "build-2")
})

test("a lost cache sends the app back to the loader, which fetches the build again", async ({ page }) => {
  await pairA(page)
  await page.evaluate(async () => {
    for (const name of await caches.keys()) await caches.delete(name)
  })
  await page.reload()
  await expectApp(page)
  expect(stub.state.requests).toContain("/")
})

/** Writes `body` over a file of the build the worker keeps, as a script on this origin could. */
const overwrite = (page: Page, path: string, body: string): Promise<void> =>
  page.evaluate(
    async ([path, body]) => {
      const name = (await caches.keys()).find((each) => each.startsWith("nd-build-"))!
      await (await caches.open(name)).put(`/app/${path}`, new Response(body))
    },
    [path, body] as const,
  )

test("a kept file changed after its check isn't served, and the loader fetches it again", async ({ page }) => {
  await pairA(page)
  await overwrite(page, "asset.txt", "poisoned")
  await page.reload()
  await expect(page.locator("#app")).toHaveText("App running This build changed after it was checked.")
  stub.state.requests = []
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page, "build-1")
  expect(stub.state.requests).toContain("/__stub/file")
})

test("a kept file changed to the same size is caught by its hash", async ({ page }) => {
  await pairA(page)
  await overwrite(page, "asset.txt", "build-X")
  await page.reload()
  await expect(page.locator("#app")).toHaveText("App running This build changed after it was checked.")
})

test("a build that lost a kept file isn't offered with the computer away: the loader waits for it", async ({ page }) => {
  await pairA(page)
  await page.evaluate(async () => {
    const name = (await caches.keys()).find((each) => each.startsWith("nd-build-"))!
    await (await caches.open(name)).delete("/app/asset.txt")
  })
  await page.reload()
  await expect(page.locator("#app")).toHaveText("App running This build changed after it was checked.")
  stub.state.hostHere = false
  await page.goto(`${stub.origin(slotA)}/`)
  await page.waitForTimeout(9000)
  await expect(screen(page)).toHaveAttribute("data-screen", "loading")
  stub.state.hostHere = true
  await expectApp(page, "build-1")
})

test("a kept manifest changed after activation sends the app to the loader", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "stopping the service worker needs Chromium's DevTools protocol")
  await pairA(page)
  await page.evaluate(async () => {
    const cache = await caches.open("nd-loader-state")
    const kept = (await (await cache.match("/__nd/state"))!.json()) as { current: string; builds: Record<string, { manifest: { files: { headers: Record<string, string> }[] } }> }
    for (const file of kept.builds[kept.current]!.manifest.files) delete file.headers["content-security-policy"]
    await cache.put("/__nd/state", new Response(JSON.stringify(kept), { headers: { "content-type": "application/json" } }))
  })
  // The worker remembers a manifest it checked; a fresh one reads the kept state again.
  const devtools = await page.context().newCDPSession(page)
  await devtools.send("ServiceWorker.enable")
  await devtools.send("ServiceWorker.stopAllWorkers")
  stub.state.requests = []
  await page.goto(`${stub.origin(slotA)}/app/`)
  await expectApp(page, "build-1")
  expect(stub.state.requests).toContain("/__stub/manifest")
})

test("a changed page sends the app to the loader, which repairs the build", async ({ page }) => {
  await pairA(page)
  await overwrite(page, "index.html", "<!doctype html><title>App</title><p id=app>poisoned</p>")
  await page.goto(`${stub.origin(slotA)}/app/`)
  await expectApp(page, "build-1")
})

test("with the computer away, a changed build isn't opened: the loader waits for the computer", async ({ page }) => {
  await pairA(page)
  await overwrite(page, "index.html", "<!doctype html><title>App</title><p id=app>poisoned</p>")
  stub.state.hostHere = false
  await page.goto(`${stub.origin(slotA)}/app/`)
  await page.waitForURL(`${stub.origin(slotA)}/`)
  // Past the 8 s a cached build is waited for: there's none to fall back on any more.
  await page.waitForTimeout(9000)
  await expect(screen(page)).toHaveAttribute("data-screen", "loading")
  stub.state.hostHere = true
  await expectApp(page, "build-1")
})

test("a refresh of the same build fetches a kept file that changed, rather than refuse the build", async ({ page }) => {
  await pairA(page)
  await overwrite(page, "app.js", "document.title = 'poisoned'")
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page, "build-1")
})

test("a new build doesn't reuse a kept file that changed: it's fetched again", async ({ page }) => {
  await pairA(page)
  await overwrite(page, "app.js", "document.title = 'poisoned'")
  stub.state.build = appBuild("build-2")
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page, "build-2")
})

test("an old build no page runs is dropped once a new one is current", async ({ page }) => {
  await pairA(page)
  await page.goto(`${stub.origin(slotA)}/loader/icon.svg`)
  stub.state.build = appBuild("build-2")
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page, "build-2")
  const builds = (await page.evaluate(() => caches.keys())).filter((name) => name.startsWith("nd-build-"))
  expect(builds).toHaveLength(1)
})

test("a build whose page says no policy isn't activated", async ({ page }) => {
  stub.state.build = appBuild("bad", { policy: false })
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
  await expect(screen(page)).toContainText("The service worker refused it.")
})

test("a new build that fails its checks leaves the last one in place", async ({ page }) => {
  await pairA(page)
  // build-2's asset doesn't match the hash its manifest gives.
  const broken = appBuild("build-2")
  broken.files["asset.txt"].bytes = Buffer.from("tampered")
  stub.state.build = broken
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
  await page.goto(`${stub.origin(slotA)}/app/`)
  await expectApp(page, "build-1")
})

test("a refused new build offers the last version, which still runs", async ({ page }) => {
  await pairA(page)
  const broken = appBuild("build-2")
  broken.files["asset.txt"].bytes = Buffer.from("tampered")
  stub.state.build = broken
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
  // The refused build left no cache behind: only build-1's.
  expect((await page.evaluate(() => caches.keys())).filter((name) => name.startsWith("nd-build-"))).toHaveLength(1)
  stub.state.requests = []
  await page.getByRole("button", { name: "Open the last version" }).click()
  await expectApp(page, "build-1")
  // From the service worker's cache: the relay never saw /app/.
  expect(stub.state.requests.filter((path) => path.startsWith("/app"))).toEqual([])
})

test("a refusal only offers a version that the active worker still holds", async ({ page }) => {
  await pairA(page)
  const broken = appBuild("build-2")
  broken.files["asset.txt"].bytes = Buffer.from("tampered")
  stub.state.build = broken
  await page.route("**/__stub/manifest", async route => {
    // The browser drops the worker's stored state after refresh read its initial status.
    await page.evaluate(() => caches.delete("nd-loader-state"))
    await route.continue()
  })
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
  await expect(page.getByRole("button", { name: "Open the last version" })).toHaveCount(0)
})

test("a refused build right after pairing again doesn't offer the build from before", async ({ page }) => {
  await pairA(page)
  ;(stub.state.devices as Set<string>).clear()
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  const broken = appBuild("build-2")
  broken.files["asset.txt"].bytes = Buffer.from("tampered")
  stub.state.build = broken
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
  await expect(page.getByRole("button", { name: "Open the last version" })).toHaveCount(0)
})

test("a refused first build has no last version to offer", async ({ page }) => {
  stub.state.build = appBuild("bad", { policy: false })
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
  await expect(page.getByRole("button", { name: "Open the last version" })).toHaveCount(0)
})

test.describe("the address says what became of pairing", () => {
  const address = (page: Page) => {
    const url = new URL(page.url())
    return `${url.pathname}${url.search}`
  }
  /** Every address the page takes from here on, in order: navigations and `replaceState` alike. */
  const addresses = (page: Page): string[] => {
    const seen: string[] = []
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return
      const url = new URL(frame.url())
      seen.push(`${url.pathname}${url.search}`)
    })
    return seen
  }
  /** A sign-in the computer registered, whose answer never came: the key is left pending. */
  const pairWithLostAnswer = async (page: Page) => {
    stub.state.loseAnswer = true
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "lost")
    expect(address(page), "a lost answer is nothing definite").toBe("/")
    expect((await clientRecords(page)).sort()).toEqual(["device", `pin:${slotA}`])
  }

  test("`/?paired` once the sign-in succeeded, before the app opens, and again on a later visit", async ({ page }) => {
    const seen = addresses(page)
    await pairA(page)
    expect(seen).toContain("/?paired")
    expect(seen.indexOf("/?paired")).toBeLessThan(seen.indexOf("/app/"))
    expect(seen).not.toContain("/?unpaired")
    seen.length = 0
    await page.goto(`${stub.origin(slotA)}/`)
    await expectApp(page)
    expect(seen.indexOf("/?paired")).toBeLessThan(seen.indexOf("/app/"))
    expect(seen.indexOf("/?paired")).toBeGreaterThan(-1)
  })

  test("a code the computer refused: `/?unpaired`, which a reload clears", async ({ page }) => {
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, "SPENTCODE0000000"))
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    await expect(screen(page)).toContainText("already used or has expired")
    expect(address(page)).toBe("/?unpaired")
    await page.reload()
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(address(page)).toBe("/")
  })

  test("opened with no link and nothing kept: `/?unpaired`", async ({ page }) => {
    await page.goto(`${stub.origin(slotB)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(address(page)).toBe("/?unpaired")
  })

  test("a link that never reached the computer says nothing; the next open, with nothing kept, says `/?unpaired`", async ({ page }) => {
    // The link's key isn't this computer's: no pin, no key, and the code was never sent.
    await page.goto(linkFor(stub.origin(slotB), hostKeyB, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    await expect(screen(page)).toContainText("doesn't match your computer")
    expect(address(page)).toBe("/")
    await page.goto(`${stub.origin(slotB)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(address(page)).toBe("/?unpaired")
  })

  test("waiting for the computer with the link says nothing", async ({ page }) => {
    stub.state.hostHere = false
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "waiting")
    expect(address(page)).toBe("/")
  })

  test("a sign-in whose answer was lost: the next open settles it with no link, and says `/?paired`", async ({ page }) => {
    await pairWithLostAnswer(page)
    const seen = addresses(page)
    await page.goto(`${stub.origin(slotA)}/`)
    await expectApp(page)
    expect(seen.indexOf("/?paired")).toBeGreaterThan(-1)
    expect(seen).not.toContain("/?unpaired")
  })

  test("a pending key and a computer that can't be reached: nothing is said, the key is kept, and Try again settles it", async ({ page }) => {
    await pairWithLostAnswer(page)
    stub.state.close = { code: 4000, reason: "offline", advice: "offline" }
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "computer-offline")
    expect(address(page)).toBe("/")
    expect((await clientRecords(page)).sort()).toEqual(["device", `pin:${slotA}`])
    stub.state.close = undefined
    await page.getByRole("button", { name: "Try again" }).click()
    await expectApp(page)
  })

  test("a pending key waits for a computer that's away, saying nothing, and settles when it's back", async ({ page }) => {
    await pairWithLostAnswer(page)
    stub.state.hostHere = false
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "waiting")
    expect(address(page)).toBe("/")
    stub.state.hostHere = true
    await expectApp(page)
  })

  test("a pending key the computer doesn't hold: `/?unpaired`, the key goes and the pin stays", async ({ page }) => {
    await pairWithLostAnswer(page)
    ;(stub.state.devices as Set<string>).clear()
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    await expect(screen(page)).toContainText("This phone's pairing didn't finish. Make a new QR code on your computer.")
    expect(address(page)).toBe("/?unpaired")
    expect(await clientRecords(page)).toEqual([`pin:${slotA}`])
  })

  test("a pending key and a new link: the key is asked about before the new code is spent, and the computer holds it", async ({ page }) => {
    await pairWithLostAnswer(page)
    const [registered] = [...(stub.state.devices as Set<string>)]
    // A link whose code is no good: without the question first, sign-in would drop the pending
    // key unasked and then say `unpaired` for a phone the computer holds a key for.
    const seen = addresses(page)
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, "SPENTCODE0000000"))
    await expectApp(page)
    expect(seen).toContain("/?paired")
    expect(seen).not.toContain("/?unpaired")
    expect([...(stub.state.devices as Set<string>)], "the same key, and no second one").toEqual([registered])
  })

  test("a pending key that isn't answered for, then a refused code: nothing is said, since the computer may hold the key", async ({ page }) => {
    await pairWithLostAnswer(page)
    stub.state.dropHellos = 1
    const seen = addresses(page)
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, "SPENTCODE0000000"))
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    await expect(screen(page)).toContainText("already used or has expired")
    expect(address(page)).toBe("/")
    expect(seen).not.toContain("/?unpaired")
  })

  test("a relay's own close while a pending key is asked about (4002) says nothing, and keeps the key", async ({ page }) => {
    await pairWithLostAnswer(page)
    // Any relay can close a socket this way: it isn't the computer's answer.
    stub.state.close = { code: 4002, reason: "unknown-phone", advice: "unpaired" }
    const seen = addresses(page)
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "unknown-phone")
    expect(address(page)).toBe("/")
    expect(seen).not.toContain("/?unpaired")
    expect((await clientRecords(page)).sort()).toEqual(["device", `pin:${slotA}`])
    stub.state.close = undefined
    await page.getByRole("button", { name: "Try again" }).click()
    await expectApp(page)
  })

  test("after `/?unpaired`, a new try on the same page clears it: the address never says more than the try under way", async ({ page }) => {
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, "SPENTCODE0000000"))
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(address(page)).toBe("/?unpaired")
    stub.state.hostHere = false
    await page.getByRole("button", { name: "Paste a pairing link" }).click()
    await page.locator("textarea").fill(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "waiting")
    expect(address(page), "the new try isn't over").toBe("/")
    stub.state.hostHere = true
    await expectApp(page)
  })

  test("a failed pairing again on a paired phone never says `unpaired`: it's still paired", async ({ page }) => {
    await pairA(page)
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, "SPENTCODE0000000"))
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(address(page)).toBe("/?paired")
    await page.goto(`${stub.origin(slotA)}/`)
    await expectApp(page)
  })

  test("a refused build after pairing keeps `/?paired`, and Try again works", async ({ page }) => {
    await pairA(page)
    const broken = appBuild("build-2")
    broken.files["asset.txt"].bytes = Buffer.from("tampered")
    stub.state.build = broken
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "build-refused")
    expect(address(page)).toBe("/?paired")
    stub.state.build = appBuild("build-2")
    await page.getByRole("button", { name: "Try again" }).click()
    await expectApp(page, "build-2")
  })

  test("a store that can't be read says nothing, and isn't taken for an empty one", async ({ page }) => {
    await page.addInitScript(() => {
      IDBFactory.prototype.open = () => {
        throw new DOMException("The operation is insecure.", "SecurityError")
      }
    })
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "storage")
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible()
    expect(address(page)).toBe("/")
  })
})

test.describe("what the relay and the computer say", () => {
  test("a relay that isn't set up says so", async ({ page }) => {
    stub.state.configured = false
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "unconfigured")
  })

  test("a drained relay says it's paused", async ({ page }) => {
    stub.state.drained = true
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "paused")
  })

  test("no shared channel version (4005) says which side needs an update; the link pairs once they meet", async ({ page }) => {
    const code = stub.code()
    stub.state.close = { code: 4005, reason: "versions", advice: "update-host" }
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, code))
    await expect(screen(page)).toHaveAttribute("data-screen", "host-update")
    await expect(screen(page)).toContainText("4005")
    stub.state.close = { code: 4005, reason: "versions", advice: "update-page" }
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, code))
    await expect(screen(page)).toHaveAttribute("data-screen", "relay-update")
    await expect(screen(page)).toContainText("newer than this relay's page")
    // Whether the code was spent is the client's and the host's to keep (contract 2); here the
    // same link pairs once the versions meet.
    stub.state.close = undefined
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, code))
    await expectApp(page)
  })

  test("a client.js with an API version the loader doesn't know means the relay needs an update", async ({ page }) => {
    await page.route("**/client.js", (route) =>
      route.fulfill({ contentType: "text/javascript", body: "export const apiVersion = 99\nexport const channelVersions = [1]\nexport const openGuest = () => {}\n" }),
    )
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "relay-update")
    await expect(screen(page)).toContainText("doesn't match the version this loader expects")
  })

  test("a client.js that fails to load means the relay needs an update", async ({ page }) => {
    await page.route("**/client.js", (route) => route.fulfill({ status: 404, body: "" }))
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "relay-update")
    await expect(screen(page)).toContainText("doesn't match the version this loader expects")
  })

  test("a relay whose /version shares no channel version with its client.js needs an update", async ({ page }) => {
    stub.state.channels = [99]
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "relay-update")
    await expect(screen(page)).toContainText("don't speak the same version")
  })

  test("a relay that isn't set up closes the connection with 4003 unconfigured, and the phone says so", async ({ page }) => {
    stub.state.close = { code: 4003, reason: "unconfigured", advice: "not-this-relay" }
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "unconfigured")
    stub.state.close = { code: 4003, reason: "slot", advice: "not-this-relay" }
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "not-this-relay")
    // Its way out is a new QR code, not only the same link again.
    await page.getByRole("button", { name: "Pair with a new QR code" }).click()
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  })

  test("a drain closing the connection (4007) says the relay is paused while pairing", async ({ page }) => {
    stub.state.close = { code: 4007, reason: "drained", advice: "paused" }
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "paused")
  })

  test("a paired phone opens its cached build while the relay is draining", async ({ page }) => {
    await pairA(page)
    stub.state.close = { code: 4007, reason: "drained", advice: "paused" }
    await page.goto(`${stub.origin(slotA)}/`)
    await expectApp(page)
  })

  test("without /version, the loader says so and starts again by itself when the phone is back online", async ({ page }) => {
    await pairA(page)
    stub.state.versionDown = true
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "offline")
    stub.state.versionDown = false
    await page.evaluate(() => dispatchEvent(new Event("online")))
    await expectApp(page)
  })
})

test("a download that drops partway leaves the paired phone on its cached build", async ({ page }) => {
  await pairA(page)
  Object.assign(stub.state, { build: appBuild("build-2"), filesDown: true })
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page, "build-1")
})

test("pairs from a pasted link", async ({ page }) => {
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  await page.getByRole("button", { name: "Paste a pairing link" }).click()
  await page.locator("textarea").fill(`${stub.origin(slotB)}/#t1.${hostKeyA}.${stub.code()}`)
  await expect(screen(page)).toContainText(`That link is for ${stub.origin(slotB)}`)
  await page.locator("textarea").fill(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expectApp(page)
})

test("a long line wraps inside the card on a narrow phone, never cut off", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  await page.getByRole("button", { name: "Paste a pairing link" }).click()
  await page.locator("textarea").fill(`${stub.origin(slotB)}/#t1.${hostKeyA}.${stub.code()}`)
  const note = page.locator("p.note")
  await expect(note).toContainText(`That link is for ${stub.origin(slotB)}`)
  const fits = await note.evaluate((line) => {
    const main = line.closest("main")!.getBoundingClientRect()
    const box = line.getBoundingClientRect()
    return line.scrollWidth <= line.clientWidth && box.right <= main.right
  })
  expect(fits).toBe(true)
})

test("the relay's /app/ goes back to the loader, which says to open a browser", async ({ request }) => {
  const answer = await request.get(`${stub.origin(slotA)}/app/`, { maxRedirects: 0 })
  expect(answer.status()).toBe(302)
  expect(answer.headers()["location"]).toBe("/?from=app")
})

test("serves the viewer frame with its own policy", async ({ request }) => {
  const [hash] = stub.loader.viewerFrames
  const answer = await request.get(`${stub.origin(slotA)}/loader/viewer-frame/${hash}.html`)
  expect(answer.status()).toBe(200)
  expect(answer.headers()["x-frame-options"]).toBe("SAMEORIGIN")
  expect(answer.headers()["content-security-policy"]).toContain("script-src 'sha256-")
  expect(answer.headers()["content-security-policy"]).not.toContain("frame-ancestors")
})

test("serves the loader with its policy", async ({ request }) => {
  const answer = await request.get(`${stub.origin(slotA)}/`)
  expect(answer.headers()["content-security-policy"]).toContain("frame-ancestors 'none'")
  expect(answer.headers()["cross-origin-opener-policy"]).toBe("same-origin")
  expect((await request.get(`${stub.origin(slotA)}/sw.js`)).headers()["content-type"]).toContain("javascript")
  expect((await request.post(`${stub.origin(slotA)}/`)).status()).toBe(405)
})

test("serves the fonts by their contents, kept for good, with no policy breach", async ({ page, request }) => {
  stub.state.hostHere = false
  const breaches: string[] = []
  await page.exposeFunction("__breach", (what: string) => breaches.push(what))
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (event) => (window as unknown as { __breach: (what: string) => void }).__breach(event.violatedDirective)))
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready
    return [...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family.replaceAll('"', ""))
  })
  expect(fonts).toEqual(expect.arrayContaining(["Loader Inter", "Loader Archivo", "Loader Mono"]))
  const css = await (await request.get(`${stub.origin(slotA)}/loader/loader.css`)).text()
  const paths = [...css.matchAll(/\/loader\/fonts\/[\w-]+\.woff2/g)].map((match) => match[0])
  expect(paths).toHaveLength(3)
  for (const path of paths) {
    const answer = await request.get(`${stub.origin(slotA)}${path}`)
    expect(answer.status()).toBe(200)
    expect(answer.headers()["content-type"]).toBe("font/woff2")
    expect(answer.headers()["cache-control"]).toContain("immutable")
  }
  expect(breaches).toEqual([])
})

test("takes the scheme the app saved on this phone, and draws the pattern in the line colour", async ({ page }) => {
  stub.state.hostHere = false
  await page.emulateMedia({ colorScheme: "light" })
  await page.goto(`${stub.origin(slotA)}/loader/icon.svg`)
  await page.evaluate(() => localStorage.setItem("novadeck.theme-boot", JSON.stringify({ v: 2, scheme: "dark", theme: "coolant", schemes: ["light", "dark"] })))
  await page.goto(`${stub.origin(slotA)}/`)
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "dark")
  expect(await page.locator("body").evaluate((body) => getComputedStyle(body).backgroundColor)).toBe("rgb(17, 19, 22)")
  expect(await page.locator('meta[name="theme-color"]').first().getAttribute("content")).toBe("#111316")
  // The marks take the defs' colour, Coolant's strong line, not the ink.
  expect(await page.locator("#pattern-mark polyline").first().evaluate((line) => getComputedStyle(line).stroke)).toBe("rgb(110, 113, 121)")
})

test("a worker that registers but doesn't take the app's page means opening a browser", async ({ page }) => {
  // The loader sent the page to /app/ a moment ago, and the relay, not a worker, answered it.
  await page.goto(`${stub.origin(slotA)}/loader/icon.svg`)
  await page.evaluate(() => sessionStorage.setItem("nd-tried-app", String(Date.now())))
  await page.goto(`${stub.origin(slotA)}/?from=app`)
  await expect(screen(page)).toHaveAttribute("data-screen", "open-in-browser")
  // Long after a try, the same answer is an ordinary visit.
  await page.evaluate(() => sessionStorage.setItem("nd-tried-app", String(Date.now() - 120_000)))
  await page.goto(`${stub.origin(slotA)}/?from=app`)
  await expect(screen(page)).not.toHaveAttribute("data-screen", "open-in-browser")
})

test.describe("without service workers, on Android", () => {
  test.use({ serviceWorkers: "block", userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36" })
  test("offers to open the link in Chrome", async ({ page }) => {
    const code = stub.code()
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, code))
    await expect(screen(page)).toHaveAttribute("data-screen", "open-in-browser")
    const host = new URL(stub.origin(slotA)).host
    await expect(page.getByRole("link", { name: "Open in Chrome" })).toHaveAttribute(
      "href",
      `intent://${host}/#t1.${hostKeyA}.${code}#Intent;scheme=https;package=com.android.chrome;end`,
    )
  })
})

test.describe("without service workers", () => {
  test.use({ serviceWorkers: "block" })
  test("says to open the link in a browser, keeping the link", async ({ page }) => {
    const code = stub.code()
    await page.goto(linkFor(stub.origin(slotA), hostKeyA, code))
    await expect(screen(page)).toHaveAttribute("data-screen", "open-in-browser")
    await expect(page.locator("input.link")).toHaveValue(linkFor(stub.origin(slotA), hostKeyA, code))
  })
})

test.describe("single origin", () => {
  test.beforeEach(() => {
    Object.assign(stub.state, { layout: "single", slot: slotA })
  })

  test("pairs, and shows the offline screen while /version can't be read", async ({ page }) => {
    await pairA(page, stub.origin(null))
    stub.state.versionDown = true
    await page.reload()
    await expect(page.locator("main")).toHaveAttribute("data-screen", "offline")
    stub.state.versionDown = false
    await page.getByRole("button", { name: "Try again" }).click()
    await expectApp(page)
  })

  test("a single-origin relay no computer uses yet says so", async ({ page }) => {
    stub.state.slot = null
    await page.goto(`${stub.origin(null)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "no-computer")
  })

  test("back online with the same binding, the offline screen opens the cached build by itself", async ({ page }) => {
    await pairA(page, stub.origin(null))
    stub.state.versionDown = true
    await page.reload()
    await expect(screen(page)).toHaveAttribute("data-screen", "offline")
    stub.state.versionDown = false
    await page.evaluate(() => dispatchEvent(new Event("online")))
    await expectApp(page)
  })

  test("back online after a rebind, the old computer's data is cleared before anything runs", async ({ page }) => {
    await pairA(page, stub.origin(null))
    stub.state.versionDown = true
    await page.reload()
    await expect(screen(page)).toHaveAttribute("data-screen", "offline")
    // The relay was rebound while the phone couldn't see it.
    Object.assign(stub.state, { versionDown: false, slot: slotB, hostKey: hostKeyB })
    await page.evaluate(() => dispatchEvent(new Event("online")))
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect((await page.evaluate(() => caches.keys())).some((name) => name.startsWith("nd-build-"))).toBe(false)
    // The device and the old computer's pin went with it.
    expect(await clientRecords(page)).toEqual([])
  })

  test("a crafted link can't un-pair the phone: its key must match the bound slot's pin", async ({ page }) => {
    await pairA(page, stub.origin(null))
    await page.goto(linkFor(stub.origin(null), hostKeyB, stub.code()))
    await expect(screen(page)).toHaveAttribute("data-screen", "wrong-computer")
    await page.goto(`${stub.origin(null)}/`)
    await expectApp(page)
  })

  test("a changed bound slot clears the old computer's data first", async ({ page }) => {
    await pairA(page, stub.origin(null))
    Object.assign(stub.state, { slot: slotB, hostKey: hostKeyB })
    await page.reload()
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    // The old build is gone, and so are the device and the pin: scanning shows, and B pairs.
    expect((await page.evaluate(() => caches.keys())).some((name) => name.startsWith("nd-build-"))).toBe(false)
    expect(await clientRecords(page)).toEqual([])
    // Nothing is held now, but on the relay's word alone: that's not `unpaired`.
    expect(`${new URL(page.url()).pathname}${new URL(page.url()).search}`).toBe("/")
    await page.goto(linkFor(stub.origin(null), hostKeyB, stub.code()))
    await expectApp(page)
  })

  /** What the old computer's build can do on the origin: erase the loader's marker and say, in the
   *  worker's kept state, that the origin is a slot's own with no bound slot. */
  const eraseMarkers = (page: Page): Promise<void> =>
    page.evaluate(async () => {
      localStorage.clear()
      const cache = await caches.open("nd-loader-state")
      const kept = (await (await cache.match("/__nd/state"))!.json()) as Record<string, unknown>
      await cache.put("/__nd/state", new Response(JSON.stringify({ ...kept, mode: "per-slot", boundSlot: null }), { headers: { "content-type": "application/json" } }))
    })

  test("a build that erased the markers can't skip the cleanup: a bound slot with no pin clears the origin", async ({ page }) => {
    await pairA(page, stub.origin(null))
    await eraseMarkers(page)
    Object.assign(stub.state, { slot: slotB, hostKey: hostKeyB })
    await page.goto(`${stub.origin(null)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect((await page.evaluate(() => caches.keys())).some((name) => name.startsWith("nd-build-"))).toBe(false)
    expect(await clientRecords(page)).toEqual([])
  })

  test("the worker checks the bound slot on a single origin whatever its kept state says", async ({ page }) => {
    await pairA(page, stub.origin(null))
    await eraseMarkers(page)
    Object.assign(stub.state, { slot: slotB, hostKey: hostKeyB })
    await page.goto(`${stub.origin(null)}/app/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
    expect(await clientRecords(page)).toEqual([])
  })

  test("the computer this phone pinned keeps its data, markers or not", async ({ page }) => {
    await pairA(page, stub.origin(null))
    await page.evaluate(() => localStorage.clear())
    await page.goto(`${stub.origin(null)}/`)
    await expectApp(page)
    expect(await clientRecords(page)).toEqual(expect.arrayContaining(["device", `pin:${slotA}`]))
  })

  test("data the old build left only in localStorage is cleared too", async ({ page }) => {
    await pairA(page, stub.origin(null))
    await page.evaluate(async () => {
      localStorage.setItem("left", "from-A")
      for (const name of await caches.keys()) await caches.delete(name)
      await new Promise((resolve) => {
        const request = indexedDB.deleteDatabase("novadeck-link")
        request.onsuccess = request.onerror = resolve
      })
    })
    Object.assign(stub.state, { slot: slotB, hostKey: hostKeyB })
    await page.goto(linkFor(stub.origin(null), hostKeyB, stub.code()))
    await expectApp(page)
    expect(await page.evaluate(() => localStorage.getItem("left"))).toBeNull()
  })

  test("a cached build kept for another slot isn't opened while the computer is away: no loop back here", async ({ page }) => {
    await pairA(page, stub.origin(null))
    // A pin for the new slot, as a live old tab could write, keeps the cleanup from running.
    await page.evaluate(
      (slot) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.open("novadeck-link", 1)
          request.onsuccess = () => {
            const put = request.result.transaction("kv", "readwrite").objectStore("kv").put("forged", `pin:${slot}`)
            put.onsuccess = () => {
              request.result.close()
              resolve()
            }
          }
        }),
      slotB,
    )
    Object.assign(stub.state, { slot: slotB, hostKey: hostKeyB, hostHere: false })
    stub.state.requests = []
    await page.goto(`${stub.origin(null)}/`)
    await page.waitForTimeout(9000)
    await expect(screen(page)).toHaveAttribute("data-screen", "loading")
    expect(stub.state.requests.filter((path) => path === "/").length).toBeLessThan(3)
  })

  test("asks to close other tabs while one holds the old data", async ({ page, context }) => {
    await pairA(page, stub.origin(null))
    const holder = await context.newPage()
    await holder.goto(`${stub.origin(null)}/loader/icon.svg`)
    await holder.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const request = indexedDB.open("held-by-app", 1)
          request.onsuccess = () => {
            ;(window as unknown as { held: IDBDatabase }).held = request.result
            resolve()
          }
        }),
    )
    Object.assign(stub.state, { slot: slotB, hostKey: hostKeyB })
    await page.goto(`${stub.origin(null)}/`)
    await expect(screen(page)).toHaveAttribute("data-screen", "close-tabs")
    await holder.close()
    await expect(screen(page)).toHaveAttribute("data-screen", "scan")
  })
})

test("a returning loader can check the installed worker without registering it again", async ({ page }) => {
  await pairA(page)
  await page.addInitScript(() => {
    navigator.serviceWorker.register = async () => { throw new Error("duplicate registration") }
  })
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page)
})

test("a returning loader accepts current status when the window still reports activating", async ({ page }) => {
  await pairA(page)
  await page.addInitScript(() => {
    Object.defineProperty(ServiceWorker.prototype, "state", { get: () => "activating" })
  })
  await page.goto(`${stub.origin(slotA)}/`)
  await expectApp(page)
})

test("a worker below the relay revision times out before a pairing or file request", async ({ page }) => {
  await page.route("**/version", async route => {
    const response = await route.fetch()
    const version = await response.json()
    await route.fulfill({ json: { ...version, policy: { ...version.policy, revision: version.policy.revision + 1 } } })
  })
  const began = Date.now()
  await page.goto(linkFor(stub.origin(slotA), hostKeyA, stub.code()))
  await expect(screen(page)).toHaveAttribute("data-screen", "worker-update", { timeout: 15_000 })
  expect(Date.now() - began).toBeGreaterThanOrEqual(9900)
  await expect(screen(page)).toContainText("Check your connection and try again.")
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible()
  expect(stub.state.requests.some(path => path.startsWith("/__stub/") || path.startsWith("/app/"))).toBe(false)
})
