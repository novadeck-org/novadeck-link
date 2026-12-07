// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest"
import { readFragment, readLink, slotOfHost } from "../../src/shared/link.ts"

const key = Buffer.alloc(32, 7).toString("base64url")

describe("the pairing link", () => {
  it("reads a t1 fragment", () => {
    expect(readFragment(`#t1.${key}.ABCDEFGH12345678`)).toEqual({ hostKey: key, code: "ABCDEFGH12345678" })
    expect(readFragment(`t1.${key}.ABCDEFGH12345678`)).toEqual({ hostKey: key, code: "ABCDEFGH12345678" })
  })
  it("refuses anything else", () => {
    expect(readFragment("")).toBeUndefined()
    expect(readFragment(`#t2.${key}.ABCD1234`)).toBeUndefined()
    expect(readFragment(`#t1.${key.slice(1)}.ABCD1234`)).toBeUndefined()
    expect(readFragment(`#t1.${key}.AB`)).toBeUndefined()
    expect(readFragment(`#t1.${key}.ABCD1234.extra`)).toBeUndefined()
    // 43 characters whose last carries bits past the 32 bytes.
    expect(readFragment(`#t1.${key.slice(0, 42)}B.ABCD1234`)).toBeUndefined()
  })
  it("reads a pasted link for this page, and says when it's for another", () => {
    const origin = "https://abcdefghijklmnopqrstuvwxyz.novadeck.link"
    expect(readLink(` ${origin}/#t1.${key}.ABCD1234 `, origin)).toEqual({ kind: "pairing", pairing: { hostKey: key, code: "ABCD1234" } })
    expect(readLink(`https://other.novadeck.link/#t1.${key}.ABCD1234`, origin)).toEqual({ kind: "elsewhere", origin: "https://other.novadeck.link" })
    expect(readLink(`#t1.${key}.ABCD1234`, origin).kind).toBe("pairing")
    expect(readLink("hello", origin).kind).toBe("not-a-link")
    expect(readLink(`${origin}/`, origin).kind).toBe("not-a-link")
  })
  it("reads the slot from a per-slot hostname", () => {
    expect(slotOfHost("abcdefghijklmnopqrstuvwxyz.novadeck.link")).toBe("abcdefghijklmnopqrstuvwxyz")
    expect(slotOfHost("abcdefghijklmnopqrstuvwxyz")).toBeUndefined()
    expect(slotOfHost("relay.someone.workers.dev")).toBeUndefined()
    expect(slotOfHost("abcdefghijklmnopqrstuvwxy1.novadeck.link")).toBeUndefined()
  })
})
