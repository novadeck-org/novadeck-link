// SPDX-License-Identifier: GPL-3.0-or-later
import { pathOk, readManifest, sha256Hex, type Manifest } from "./manifest.ts"

export type SignedEnvelope = { statement: string; manifest: string; signature?: string }
export type RelayPolicy = {
  format: 1
  revision: number
  mode: "release" | "any" | readonly string[]
  keys: readonly { id: string; jwk: JsonWebKey }[]
  floor: string
  revoked: readonly string[]
}

const limit = 4 * 1024 * 1024
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const sidecar = /^build\.(manifest|statement|sig)$/
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const invalid = (): never => { throw new Error("invalid") }
const refused = (): never => { throw new Error("policy") }

function unpack(envelope: SignedEnvelope) {
  let total = 0
  function bytes(text: string) {
    if (typeof text !== "string" || text.length % 4 !== 0 || text.length > 4 * Math.ceil((limit - total) / 3)) invalid()
    const size = text.length / 4 * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0)
    total += size
    if (total > limit) invalid()
    const raw = atob(text)
    if (raw.length !== size) invalid()
    const result = new Uint8Array(size)
    for (let i = 0; i < size; i++) result[i] = raw.charCodeAt(i)
    return result
  }
  return { statement: bytes(envelope.statement), manifest: bytes(envelope.manifest),
    signature: envelope.signature === undefined ? undefined : bytes(envelope.signature) }
}

function atLeast(actual: string, floor: string): boolean {
  if (!version.test(actual) || !version.test(floor)) invalid()
  const minimum = floor.split(".")
  for (const [i, part] of actual.split(".").entries()) {
    const target = minimum[i]!
    if (part.length !== target.length) return part.length > target.length
    if (part !== target) return part > target
  }
  return true
}

export async function verifySigned(envelope: SignedEnvelope, policy: RelayPolicy, frames: readonly string[]):
    Promise<{ id: string; manifest: Manifest; signed: boolean }> {
  const { statement, manifest: bytes, signature } = unpack(envelope)
  const prefix = "novadeck-web-build/1\n"
  const text = decoder.decode(statement)
  if (!text.startsWith(prefix)) invalid()
  const fields = JSON.parse(text.slice(prefix.length))
  if (typeof fields?.version !== "string" || typeof fields.commit !== "string" ||
      !/^[0-9a-f]{40}$/.test(fields.commit) || fields.manifest !== await sha256Hex(bytes)) invalid()
  const id = await sha256Hex(statement)
  if (!atLeast(fields.version, policy.floor) || policy.revoked.includes(id)) refused()

  let signed = false
  if (signature !== undefined) {
    if (signature.length !== 64) invalid()
    for (const { id: keyId, jwk } of policy.keys) {
      if (Array.isArray(policy.mode) && !policy.mode.includes(keyId)) continue
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
      if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, statement)) {
        signed = true
        break
      }
    }
    // Open policy admits an unrecognised signer as an unsigned build.
    if (!signed && policy.mode !== "any") refused()
  } else if (policy.mode !== "any") refused()

  const raw = JSON.parse(decoder.decode(bytes))
  const manifest = readManifest(raw)
  if (typeof manifest === "string") return invalid()
  if (manifest.viewerFrame !== undefined && !frames.includes(manifest.viewerFrame)) refused()
  const files = manifest.files.map((entry, i) => {
    const file = raw.files[i].file
    if (typeof file !== "string" || !pathOk(file) || sidecar.test(file) || sidecar.test(entry.path)) invalid()
    return { ...entry, file }
  })
  return { id, manifest: { ...manifest, files }, signed }
}
