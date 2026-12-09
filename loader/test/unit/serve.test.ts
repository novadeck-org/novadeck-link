// SPDX-License-Identifier: GPL-3.0-or-later
// The built dist/serve.js, as the relays import it: run `pnpm build` (or `--stub`) first.
import { existsSync } from "node:fs"
import { describe, expect, it } from "vitest"

const built = existsSync(new URL("../../dist/serve.js", import.meta.url))

describe.skipIf(!built)("serveLoader", async () => {
  const { serveLoader, loader } = built ? await import("../../dist/serve.js" as string) : ({} as never)
  it("answers the loader's paths with their headers", () => {
    for (const path of ["/", "/index.html", "/client.js", "/sw.js", "/loader/loader.js", "/loader/qr.js"]) {
      const answer = serveLoader("GET", path)
      expect(answer?.status, path).toBe(200)
      expect(answer.headers["x-content-type-options"]).toBe("nosniff")
      expect(Number(answer.headers["content-length"])).toBe(answer.body.byteLength)
    }
    expect(serveLoader("GET", "/").headers["content-security-policy"]).toContain("frame-ancestors 'none'")
  })
  it("answers HEAD without a body, and refuses other methods", () => {
    expect(serveLoader("HEAD", "/").body).toBeNull()
    expect(serveLoader("POST", "/").status).toBe(405)
  })
  it("sends /app/ back to the loader, and leaves the rest to the relay", () => {
    expect(serveLoader("GET", "/app/").headers.location).toBe("/?from=app")
    expect(serveLoader("GET", "/app/assets/x.js").status).toBe(302)
    expect(serveLoader("GET", "/version")).toBeNull()
    expect(serveLoader("GET", "/r1/guest")).toBeNull()
    expect(serveLoader("GET", "/loader/../sw.js")).toBeNull()
    expect(serveLoader("GET", "/apple")).toBeNull()
  })
  it("serves each viewer frame it carries by its hash", () => {
    for (const hash of loader.viewerFrames) {
      const answer = serveLoader("GET", `/loader/viewer-frame/${hash}.html`)
      expect(answer.headers["x-frame-options"]).toBe("SAMEORIGIN")
      expect(answer.headers["content-security-policy"]).toContain("'wasm-unsafe-eval'")
      // Opaque however it's opened, not only when the app frames it sandboxed (review 12-09, row 9).
      expect(answer.headers["content-security-policy"]).toMatch(/; sandbox allow-scripts$/)
    }
    expect(loader.channelVersions.length).toBeGreaterThan(0)
  })
})
