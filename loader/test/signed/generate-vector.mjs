// SPDX-License-Identifier: GPL-3.0-or-later
// Fixture key only. Regenerating a signature changes build.sig and build.sig.der together.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { derToP1363 } from "./der.mjs"
import { frame, hash, vector } from "./fixture.mjs"

await mkdir(new URL("web/assets/", vector), { recursive: true })
const privateFile = new URL("test-only-private-key.pem", vector)
let pem = await readFile(privateFile).catch(() => undefined)
if (!pem) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  pem = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }))
  await writeFile(privateFile, pem)
}
const key = createPrivateKey(pem)
const publicKey = { id: "probe-s-test-only", jwk: createPublicKey(key).export({ format: "jwk" }) }
await writeFile(new URL("public-key.json", vector), `${JSON.stringify(publicKey, null, 2)}\n`)

const ownPolicy = "default-src 'none'; script-src 'self'; connect-src 'self' wss:; frame-src 'self'"
const bodies = {
  "assets/app.js": Buffer.from(`export const viewerFrame = "/loader/viewer-frame/${frame}.html";\n`),
  "assets/worker.js": Buffer.from("self.onmessage = () => self.postMessage('ready');\n"),
  "index.tunnel.html": Buffer.from(`<!doctype html>\n<html><head><meta http-equiv="Content-Security-Policy" content="${ownPolicy}"><script type="module" src="/app/assets/app.js"></script></head><body>Probe S</body></html>\n`),
}
for (const [file, body] of Object.entries(bodies)) await writeFile(new URL(`web/${file}`, vector), body)
const files = Object.entries(bodies).map(([file, body]) => ({
  path: file === "index.tunnel.html" ? "index.html" : file,
  file,
  size: body.length,
  sha256: hash(body),
  headers: {
    "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
    "content-security-policy": ownPolicy,
    "cross-origin-opener-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  },
}))
// Spaces, indentation, and the final LF are covered by the signed statement's manifest digest.
const manifest = Buffer.from(`${JSON.stringify({ files, viewerFrame: frame }, null, 2)}\n`)
await writeFile(new URL("build.manifest", vector), manifest)
const statement = Buffer.from(`novadeck-web-build/1\n${JSON.stringify({ version: "1.2.3", commit: "0123456789abcdef0123456789abcdef01234567", manifest: hash(manifest) }, null, 2)}\n`)
await writeFile(new URL("build.statement", vector), statement)
const der = execFileSync("/usr/bin/openssl", ["dgst", "-sha256", "-sign", fileURLToPath(privateFile), fileURLToPath(new URL("build.statement", vector))])
await writeFile(new URL("build.sig.der", vector), der)
await writeFile(new URL("build.sig", vector), derToP1363(der))

const origins = ["https://aaaaaaaaaaaaaaaaaaaaaaaaaa.novadeck.link", "https://bbbbbbbbbbbbbbbbbbbbbbbbbb.novadeck.link"]
const responses = origins.map((origin) => ({
  origin,
  preflight: { type: "ok", id: hash(statement) },
  activation: { type: "activated", id: hash(statement) },
  files: files.map((file) => ({
    path: `/app/${file.path}`,
    sha256: file.sha256,
    status: 200,
    headers: {
      ...file.headers,
      "content-security-policy": `${ownPolicy}, connect-src ${origin} ${origin.replace("https:", "wss:")}; form-action 'none'; frame-ancestors 'none'`,
    },
  })),
}))
await writeFile(new URL("expected.json", vector), `${JSON.stringify({ id: hash(statement), manifest: hash(manifest), signed: true, responses }, null, 2)}\n`)
