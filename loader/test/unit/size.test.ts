// SPDX-License-Identifier: GPL-3.0-or-later
// What the loader costs a phone on a slow link (design §1: the QR decoder counts toward the loader's
// size), gzipped as Cloudflare's edge sends it; a self-hosted Node relay sends it uncompressed,
// about 2.6 times larger. Needs `pnpm build` (CI builds first; skipped otherwise). Raise a budget
// only on purpose.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"

const www = new URL("../../dist/www/", import.meta.url)
const built = existsSync(new URL("client.js", www))
const gz = (...paths: string[]): number => paths.reduce((sum, path) => sum + gzipSync(readFileSync(new URL(path, www)), { level: 9 }).length, 0)
const KiB = 1024

describe.skipIf(!built)("the loader's size, gzipped", () => {
  it("the first page: index.html, its stylesheet, icon and manifest, scheme.js, loader.js and client.js", () => {
    expect(gz("index.html", "loader/loader.css", "loader/icon.svg", "loader/app.webmanifest", "loader/scheme.js", "loader/loader.js", "client.js")).toBeLessThan(48 * KiB)
  })
  it("the fonts, fetched beside the first page and kept for good (woff2 is compressed already)", () => {
    const fonts = new URL("loader/fonts/", www)
    const total = readdirSync(fonts).reduce((sum, name) => sum + statSync(new URL(name, fonts)).size, 0)
    expect(total).toBeLessThan(36 * KiB)
  })
  it("the scanner, loaded only when the camera opens", () => {
    expect(gz("loader/qr.js")).toBeLessThan(56 * KiB)
  })
  it("the service worker served under the relay policy", async () => {
    const { configureLoader } = await import(new URL("../../dist/serve.js", import.meta.url).href)
    const raw = readFileSync(new URL("../../../policy/relay.json", import.meta.url), "utf8")
    const { serveLoader } = await configureLoader(raw)
    const response = serveLoader("GET", "/sw.js")
    expect(response.status).toBe(200)
    expect(gzipSync(response.body, { level: 9 }).length).toBeLessThanOrEqual(7_621)
  })
})
