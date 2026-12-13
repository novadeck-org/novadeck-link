// SPDX-License-Identifier: GPL-3.0-or-later
// The built dist/serve.js, as the relays import it: run `pnpm build` (or `--stub`) first.
import { existsSync, readFileSync } from "node:fs"
import { Script } from "node:vm"
import { describe, expect, it } from "vitest"

const built = existsSync(new URL("../../dist/serve.js", import.meta.url))

describe.skipIf(!built)("serveLoader", async () => {
  const module = built ? await import("../../dist/serve.js" as string) : ({} as never)
  const raw = JSON.stringify({ format: 1, revision: 1, mode: "any", keys: [], floor: "0.0.0", revoked: [] })
  const { serveLoader, loader } = await module.configureLoader(raw)
  it("refuses loader and worker requests without a valid policy", async () => {
    for (const raw of [undefined, "{}", "invalid", JSON.stringify({ format: 2 })]) {
      const denied = await module.configureLoader(raw)
      expect(denied.loader.policy).toBeNull()
      for (const path of ["/", "/client.js", "/sw.js", "/app/"]) expect(denied.serveLoader("GET", path)?.status).toBe(503)
      expect(denied.serveLoader("HEAD", "/")?.body).toBeNull()
    }
    expect(module.serveLoader("GET", "/sw.js")?.status).toBe(503)
  })
  it("names the exact policy bytes and fills only the worker template", async () => {
    const withNewline = await module.configureLoader(raw + "\n")
    expect(loader.policy.revision).toBe(1)
    expect(loader.policy.digest).not.toBe(withNewline.loader.policy.digest)
    const worker = new TextDecoder().decode(serveLoader("GET", "/sw.js").body)
    expect(worker).not.toContain("__ND_RELAY_POLICY_TEMPLATE__")
    expect(worker).toContain('"revision":1')
    expect(serveLoader("GET", "/").body).toEqual(withNewline.serveLoader("GET", "/").body)
  })
  it("keeps policy strings as data when filling JavaScript", async () => {
    const key = JSON.parse(readFileSync(new URL("../signed/vector/public-key.json", import.meta.url), "utf8"))
    const id = 'key\"}; globalThis.compromised = true; // $& $` $\''
    const configured = await module.configureLoader(JSON.stringify({ format: 1, revision: 2, mode: "release", keys: [{ ...key, id }], floor: "0.0.0", revoked: [] }))
    const worker = new TextDecoder().decode(configured.serveLoader("GET", "/sw.js").body)
    const context = { self: { addEventListener() {} }, TextDecoder, URL, globalThis: { compromised: false } }
    new Script(worker).runInNewContext(context)
    expect(context.globalThis.compromised).toBe(false)
    expect(configured.loader.policy.keys).toEqual([id])
  })
  it("answers the loader's paths with their headers", () => {
    for (const path of ["/", "/index.html", "/client.js", "/sw.js", "/loader/loader.js", "/loader/qr.js", "/loader/rebind.js", "/loader/sign-out.js", "/loader/recovery.js", "/loader/failover.js"]) {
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
