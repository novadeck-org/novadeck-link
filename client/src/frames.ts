// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 §2.3: the plaintext inside each Noise transport message.

import { fromUtf8, readU16, readU32, u16, u32, utf8, type Bytes } from "./bytes.ts"
import { pinsType, type PinSet } from "./pins.ts"

export const FrameType = {
  mode: 0x01,
  data: 0x02,
  credit: 0x03,
  keepalive: 0x04,
  answer: 0x05,
  close: 0x06,
  pins: pinsType,
} as const

export const Mode = { wire: 0x01, bootstrap: 0x02 } as const
export type ModeName = "wire" | "bootstrap"

const MORE = 0x01
const BINARY = 0x02
const FIRST = 0x04

export const tagLength = 16
/** Header bytes of a data fragment: type and flags, plus the u32 total on a first fragment. */
export const dataHeader = (first: boolean): number => (first ? 6 : 2)

export type Frame =
  | { type: "mode"; mode: ModeName }
  | { type: "data"; first: boolean; more: boolean; binary: boolean; total: number; chunk: Bytes }
  | { type: "credit"; total: number }
  | { type: "keepalive"; nonce: Bytes | null }
  | { type: "answer"; nonce: Bytes | null; signature: Bytes | null }
  | { type: "close"; code: number; reason: string }
  | { type: "pins"; view: PinSet }

export const encodeMode = (mode: ModeName): Bytes => new Uint8Array([FrameType.mode, Mode[mode]])

export const encodeData = (first: boolean, more: boolean, binary: boolean, total: number, chunk: Uint8Array): Bytes => {
  const head = dataHeader(first)
  const out = new Uint8Array(head + chunk.length)
  out[0] = FrameType.data
  out[1] = (more ? MORE : 0) | (binary ? BINARY : 0) | (first ? FIRST : 0)
  if (first) out.set(u32(total), 2)
  out.set(chunk, head)
  return out
}

export const encodeCredit = (total: number): Bytes => {
  const out = new Uint8Array(9)
  out[0] = FrameType.credit
  new DataView(out.buffer).setBigUint64(1, BigInt(total))
  return out
}

export const encodeKeepalive = (nonce: Uint8Array | null): Bytes => {
  const out = new Uint8Array(1 + (nonce ? 32 : 0))
  out[0] = FrameType.keepalive
  if (nonce) out.set(nonce, 1)
  return out
}

export const encodeAnswer = (nonce: Uint8Array | null, signature: Uint8Array | null): Bytes => {
  if ((nonce === null) !== (signature === null)) throw new Error("answer needs both or neither")
  const out = new Uint8Array(1 + (nonce ? 32 + 64 : 0))
  out[0] = FrameType.answer
  if (nonce && signature) {
    out.set(nonce, 1)
    out.set(signature, 33)
  }
  return out
}

export const encodeClose = (code: number, reason: string): Bytes => {
  const text = utf8(reason).subarray(0, 123)
  const out = new Uint8Array(3 + text.length)
  out[0] = FrameType.close
  out.set(u16(code), 1)
  out.set(text, 3)
  return out
}

/** Null for anything malformed: the channel closes on it. */
export const decodeFrame = (bytes: Bytes, readPins?: (bytes: Bytes) => PinSet | null): Frame | null => {
  if (bytes.length < 1) return null
  switch (bytes[0]) {
    case FrameType.pins: {
      const view = readPins?.(bytes)
      return view ? { type: "pins", view } : null
    }
    case FrameType.mode:
      if (bytes.length !== 2) return null
      return bytes[1] === Mode.wire ? { type: "mode", mode: "wire" } : bytes[1] === Mode.bootstrap ? { type: "mode", mode: "bootstrap" } : null
    case FrameType.data: {
      if (bytes.length < 2) return null
      const flags = bytes[1]!
      if ((flags & ~(MORE | BINARY | FIRST)) !== 0) return null
      const first = (flags & FIRST) !== 0
      if (first && bytes.length < 6) return null
      return {
        type: "data",
        first,
        more: (flags & MORE) !== 0,
        binary: (flags & BINARY) !== 0,
        total: first ? readU32(bytes, 2) : 0,
        chunk: bytes.subarray(dataHeader(first)) as Bytes,
      }
    }
    case FrameType.credit: {
      if (bytes.length !== 9) return null
      const total = new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(1)
      if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null
      return { type: "credit", total: Number(total) }
    }
    case FrameType.keepalive:
      if (bytes.length === 1) return { type: "keepalive", nonce: null }
      if (bytes.length === 33) return { type: "keepalive", nonce: bytes.slice(1) }
      return null
    case FrameType.answer:
      if (bytes.length === 1) return { type: "answer", nonce: null, signature: null }
      if (bytes.length === 97) return { type: "answer", nonce: bytes.slice(1, 33), signature: bytes.slice(33) }
      return null
    case FrameType.close: {
      if (bytes.length < 3 || bytes.length > 126) return null
      let reason: string
      try {
        reason = fromUtf8(bytes.subarray(3))
      } catch {
        return null
      }
      return { type: "close", code: readU16(bytes, 1), reason }
    }
    default:
      return null
  }
}
