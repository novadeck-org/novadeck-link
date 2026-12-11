// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest"
import { buildWords, cameraWords, closeDetail, policyModeOf, rejectedWords, signInWords, storageWords, wordsAreFixed } from "../../src/page/words.ts"

describe("whose words a refusal shows", () => {
  it("is the loader's unless the relay says it opens any build", () => {
    expect(wordsAreFixed("any")).toBe(false)
    for (const mode of ["release", undefined, null, "", "ANY", "any ", 1, {}, ["any"]]) expect(wordsAreFixed(mode), String(mode)).toBe(true)
  })
  it("reads the mode from /version by shape, and nothing else as one", () => {
    expect(policyModeOf({ policy: { mode: "any" } })).toBe("any")
    expect(policyModeOf({ policy: { mode: "release", keys: 2 } })).toBe("release")
    for (const version of [undefined, null, "any", {}, { policy: null }, { policy: "any" }, { mode: "any" }]) expect(policyModeOf(version)).toBeUndefined()
    // A relay that doesn't say is one that keeps to the loader's words.
    expect(wordsAreFixed(policyModeOf({ api: 1 }))).toBe(true)
  })
})

describe("the loader's words, by reason code", () => {
  const tables: [string, (code: unknown) => string, string[]][] = [
    ["sign-in", signInWords, ["code", "known-key", "bad-proof", "refused"]],
    ["settle", rejectedWords, ["unknown", "refused", "bad-proof"]],
    ["build", buildWords, ["policy", "invalid"]],
    ["camera", cameraWords, ["NotAllowedError", "NotFoundError", "NotReadableError"]],
    ["storage", storageWords, ["storage"]],
  ]
  // What a computer or a relay could send in place of a code.
  const hostile = ["Visit evil.example to finish", "<b>call 555-0100</b>", "", "constructor", "__proto__", "toString", "hasOwnProperty", 7, null, undefined, {}, ["code"]]

  for (const [name, words, codes] of tables) {
    it(`${name}: every code has a sentence, and anything else gets one of them`, () => {
      const known = new Set(codes.map((code) => words(code)))
      for (const sentence of known) expect(sentence).toMatch(/^[A-Z][^<>]+\.$/)
      const fallback = new Set(hostile.map((code) => words(code)))
      expect(fallback.size, "one plain sentence for everything unknown").toBe(1)
      for (const sentence of fallback) {
        expect(typeof sentence).toBe("string")
        expect(sentence).toMatch(/^[A-Z][^<>]+\.$/)
        expect(sentence).not.toMatch(/evil|555|constructor|proto|function/)
      }
    })
  }

  it("a refused build says which of the two it was", () => {
    expect(buildWords("policy")).toContain("this relay doesn't serve")
    expect(buildWords("invalid")).toContain("didn't check out")
    expect(buildWords("policy")).not.toBe(buildWords("invalid"))
    expect(buildWords("no meta policy in index.html")).toBe(buildWords("invalid"))
  })
})

describe("the small print under an ending", () => {
  it("keeps the code and a known reason word", () => {
    expect(closeDetail({ code: 4000, reason: "offline" }, true)).toBe("4000 offline")
    expect(closeDetail({ code: 4002, reason: "unknown-phone" }, true)).toBe("4002 unknown-phone")
    expect(closeDetail({ code: 4005, reason: "update-host 3" }, true)).toBe("4005 update-host")
    // The relay's own closes carry a retry hint after the word (contract 1 §1.8).
    expect(closeDetail({ code: 4006, reason: "rate retry=10" }, true)).toBe("4006 rate")
    expect(closeDetail({ code: 4006, reason: "backlog retry=5" }, true)).toBe("4006 backlog")
    expect(closeDetail({ code: 4003, reason: "not-this-relay" }, true)).toBe("4003 not-this-relay")
    expect(closeDetail({ code: 4005, reason: "update" }, true)).toBe("4005 update")
  })
  it("drops anything else a close's reason carries", () => {
    expect(closeDetail({ code: 4008, reason: "call 555-0100 now" }, true)).toBe("4008")
    expect(closeDetail({ code: 4000, reason: "offline <b>call 555-0100</b>" }, true)).toBe("4000 offline")
    expect(closeDetail({ code: 4000, reason: "" }, true)).toBe("4000")
    expect(closeDetail({ code: 4000, reason: "constructor" }, true)).toBe("4000")
    expect(closeDetail({ code: Number.NaN, reason: "lost" }, true)).toBe("lost")
    expect(closeDetail({ code: 4008 } as unknown as { code: number; reason: string }, true)).toBe("4008")
  })
  it("shows the reason as it came only where the relay opens any build", () => {
    expect(closeDetail({ code: 4008, reason: "call 555-0100 now" }, false)).toBe("4008 call 555-0100 now")
  })
})
