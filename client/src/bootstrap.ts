// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 §2.6: bootstrap messages. Each is one binary data message:
//   u32 header length || UTF-8 JSON header || body bytes (page.file's answer only).

import { concat, fromUtf8, readU32, u32, utf8, type Bytes } from "./bytes.ts"

export type Envelope = { readonly header: Record<string, unknown>; readonly body: Bytes }

export const encodeEnvelope = (header: Record<string, unknown>, body: Uint8Array = new Uint8Array(0)): Bytes => {
  const json = utf8(JSON.stringify(header))
  return concat(u32(json.length), json, body)
}

export const decodeEnvelope = (data: unknown): Envelope | null => {
  if (!(data instanceof ArrayBuffer)) return null
  const bytes = new Uint8Array(data)
  if (bytes.length < 4) return null
  const length = readU32(bytes, 0)
  if (length > bytes.length - 4 || length > 64 * 1024) return null
  let header: unknown
  try {
    header = JSON.parse(fromUtf8(bytes.subarray(4, 4 + length)))
  } catch {
    return null
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) return null
  return { header: header as Record<string, unknown>, body: bytes.slice(4 + length) }
}

export type BootstrapOp = "sign-in" | "hello" | "page.manifest" | "page.signed" | "page.file" | "sign-out"
export const bootstrapOps: readonly BootstrapOp[] = ["sign-in", "hello", "page.manifest", "page.signed", "page.file", "sign-out"]
