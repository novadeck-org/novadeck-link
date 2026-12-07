// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { buildIdOf, checkFiles, headersFor, readManifest, type Manifest } from "../../src/shared/manifest.ts"
import { pagePolicy } from "../../src/shared/policy.ts"

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const page = new TextEncoder().encode(`<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'"></head>`)
const bare = new TextEncoder().encode("<!doctype html><p>no policy")
const file = (path: string, bytes: Uint8Array, type = "text/html; charset=utf-8") => ({
  path,
  size: bytes.byteLength,
  sha256: sha(bytes),
  headers: { "Content-Type": type, "Set-Cookie": "x=1", "Service-Worker-Allowed": "/" },
})

describe("the build manifest", () => {
  it("keeps only the headers a build may set, lowercased", () => {
    const manifest = readManifest({ build: "b1", files: [file("index.html", page)] }) as Manifest
    expect(manifest.files[0]!.headers).toEqual({ "content-type": "text/html; charset=utf-8" })
  })
  it("refuses what isn't a build", () => {
    expect(readManifest({ files: [] })).toBe("bad files")
    expect(readManifest({ files: [file("app.js", page, "text/javascript")] })).toBe("no index.html")
    for (const path of ["/index.html", "../x", "a/.hidden", "a//b", "a\\b", "a?b"])
      expect(readManifest({ files: [file("index.html", page), file(path, page)] })).toMatch(/bad path/)
    expect(readManifest({ files: [file("index.html", page), file("index.html", page)] })).toBe("twice: index.html")
    expect(readManifest({ files: [{ ...file("index.html", page), sha256: "x" }] })).toMatch(/bad sha256/)
    expect(readManifest({ files: [{ ...file("index.html", page), headers: {} }] })).toMatch(/no content-type/)
  })
  it("serves a page with its own policy as the header when the manifest gives none", () => {
    const manifest = readManifest({ files: [file("index.html", page)] }) as Manifest
    expect(headersFor(manifest.files[0]!, page)?.["content-security-policy"]).toBe("default-src 'none'; script-src 'self'")
    expect(headersFor(manifest.files[0]!, bare)).toBeUndefined()
  })
  it("checks every file's size, hash and policy", async () => {
    const manifest = readManifest({ files: [file("index.html", page), file("other.html", bare)] }) as Manifest
    const bodies: Record<string, Uint8Array> = { "index.html": page, "other.html": bare }
    expect(await checkFiles(manifest, async (p) => bodies[p])).toBe("no meta policy in other.html")
    expect(await checkFiles(manifest, async (p) => (p === "index.html" ? page : undefined))).toBe("missing other.html")
    const good = readManifest({ files: [file("index.html", page)] }) as Manifest
    expect(await checkFiles(good, async () => page)).toBeUndefined()
    expect(await checkFiles(good, async () => new Uint8Array(page.byteLength))).toBe("wrong hash for index.html")
  })
  it("names a build by its files", async () => {
    const a = readManifest({ build: "x", files: [file("index.html", page)] }) as Manifest
    const b = readManifest({ build: "y", files: [file("index.html", page)] }) as Manifest
    const c = readManifest({ files: [file("index.html", bare)] }) as Manifest
    expect(await buildIdOf(a)).toBe(await buildIdOf(b))
    expect(await buildIdOf(a)).not.toBe(await buildIdOf(c))
  })
})

describe("the page policy", () => {
  it("reads it as the runner does", () => {
    expect(pagePolicy(`<meta content="a 'self'" http-equiv="content-security-policy">`)).toBe("a 'self'")
    expect(pagePolicy(`<!-- <meta http-equiv="Content-Security-Policy" content="x"> -->`)).toBeUndefined()
    expect(pagePolicy(`<body><meta http-equiv="Content-Security-Policy" content="x">`)).toBeUndefined()
    expect(pagePolicy(`<meta http-equiv="Content-Security-Policy" data-content="x">`)).toBeUndefined()
  })
})
