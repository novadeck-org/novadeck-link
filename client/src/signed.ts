// SPDX-License-Identifier: GPL-3.0-or-later
// page.signed carries exact bytes as standard base64, bounded before encoding.
import { manifestMax } from "./constants.ts"

export type SignedBuild = {
  readonly statement: Uint8Array
  readonly manifest: Uint8Array
  readonly signature?: Uint8Array
}

export type SignedEnvelope = {
  readonly statement: string
  readonly manifest: string
  readonly signature?: string
}

const base64 = (bytes: Uint8Array): string => {
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += 32_768) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32_768)))
  return btoa(chunks.join(""))
}

export const encodeSigned = (build: SignedBuild): SignedEnvelope => {
  const { statement, manifest, signature } = build
  if (!(statement instanceof Uint8Array) || !(manifest instanceof Uint8Array) ||
      (signature !== undefined && !(signature instanceof Uint8Array)) ||
      statement.length + manifest.length + (signature?.length ?? 0) > manifestMax) throw new Error("bad signed build")
  return { statement: base64(statement), manifest: base64(manifest), ...(signature === undefined ? {} : { signature: base64(signature) }) }
}

export const decodeSigned = (value: unknown): SignedBuild => {
  if (typeof value !== "object" || value === null) throw new Error("bad signed envelope")
  const envelope = value as Record<string, unknown>
  let total = 0
  const bytes = (value: unknown): Uint8Array => {
    if (typeof value !== "string" || value.length % 4 !== 0 || value.length > Math.ceil((manifestMax - total) / 3) * 4) throw new Error("bad signed field")
    const raw = atob(value)
    total += raw.length
    if (total > manifestMax || btoa(raw) !== value) throw new Error("bad signed bound")
    return Uint8Array.from(raw, c => c.charCodeAt(0))
  }
  const statement = bytes(envelope["statement"])
  const manifest = bytes(envelope["manifest"])
  const signature = envelope["signature"] === undefined ? undefined : bytes(envelope["signature"])
  return { statement, manifest, ...(signature === undefined ? {} : { signature }) }
}
