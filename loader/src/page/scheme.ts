// SPDX-License-Identifier: GPL-3.0-or-later
// `/loader/scheme.js`, a classic script in the page's head, run before the first paint as the
// app's own theme-boot.js is: the loader takes the scheme the app will open in on this phone, from
// the record the app saves on this origin (`novadeck.theme-boot`), so a phone set to dark in
// Novadeck doesn't open on a light loader, nor flash one. It resolves the scheme as theme-boot.js
// does: the saved choice, "system" read against the system's, then the theme's own schemes (a
// dark-only theme opens dark). Only the scheme: the loader is drawn in Coolant, the app's default
// look, whatever theme the app uses. With no record, the stylesheet and the browser's bar follow
// the system's scheme.
export type Scheme = "light" | "dark"

/** The scheme the app opens in for a saved record and the system's scheme; none for no record. */
export const schemeOf = (saved: unknown, systemDark: boolean): Scheme | undefined => {
  if (typeof saved !== "object" || saved === null) return undefined
  const record = saved as { v?: unknown; scheme?: unknown; schemes?: unknown }
  const choice = record.scheme
  if (choice !== "system" && choice !== "light" && choice !== "dark") return undefined
  const wanted: Scheme = choice === "system" ? (systemDark ? "dark" : "light") : choice
  // Only a version-2 record names its theme's schemes, as theme-boot.js reads them.
  const schemes =
    record.v === 2 && Array.isArray(record.schemes) && record.schemes.length > 0 && record.schemes.every((each) => each === "light" || each === "dark")
      ? (record.schemes as Scheme[])
      : (["light", "dark"] as Scheme[])
  return schemes.includes(wanted) ? wanted : schemes[0]
}

const bars: Record<Scheme, string> = { light: "#e4e2dd", dark: "#111316" }

/** Sets `data-scheme` and the browser's bar from the app's record, where there is one. */
export const applyScheme = (): void => {
  try {
    let dark = false
    try {
      dark = matchMedia("(prefers-color-scheme: dark)").matches
    } catch {
      // Without media queries the system counts as light.
    }
    const scheme = schemeOf(JSON.parse(localStorage.getItem("novadeck.theme-boot") ?? "null"), dark)
    if (!scheme) return
    const root = document.documentElement
    root.dataset["scheme"] = scheme
    root.style.colorScheme = scheme
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = bars[scheme]
  } catch {
    // Storage is unavailable or the record is corrupt: the system's scheme applies.
  }
}
