// SPDX-License-Identifier: GPL-3.0-or-later
// The scheme the loader paints in, resolved from the app's saved record as its theme-boot.js does.
import { describe, expect, it } from "vitest"

import { schemeOf } from "../../src/page/scheme.ts"

const record = (scheme: string, schemes: string[] = ["light", "dark"]) => ({ v: 2, scheme, theme: "coolant", schemes })

describe("schemeOf", () => {
  it("leaves the system's scheme to the stylesheet with no usable record", () => {
    for (const saved of [null, "dark", 3, {}, { scheme: "blue" }]) expect(schemeOf(saved, true)).toBeUndefined()
  })
  it("takes a saved light or dark whatever the system's", () => {
    expect(schemeOf(record("dark"), false)).toBe("dark")
    expect(schemeOf(record("light"), true)).toBe("light")
  })
  it("reads system against the system's scheme", () => {
    expect(schemeOf(record("system"), true)).toBe("dark")
    expect(schemeOf(record("system"), false)).toBe("light")
  })
  it("opens a one-scheme theme in its own scheme, as the app does", () => {
    expect(schemeOf({ ...record("system", ["dark"]), theme: "phosphor-green" }, false)).toBe("dark")
    expect(schemeOf({ ...record("light", ["dark"]), theme: "phosphor-amber" }, false)).toBe("dark")
  })
  it("reads an older record's schemes as both", () => {
    expect(schemeOf({ v: 1, scheme: "light", schemes: ["dark"] }, true)).toBe("light")
    expect(schemeOf({ v: 2, scheme: "light", schemes: ["blue"] }, true)).toBe("light")
  })
})
