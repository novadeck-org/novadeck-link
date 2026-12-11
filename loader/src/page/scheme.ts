// SPDX-License-Identifier: GPL-3.0-or-later
// `/loader/scheme.js`, a classic script in the page's head, run before the first paint as the
// app's own theme-boot.js is: the loader takes the scheme the app was last shown in on this phone,
// from the record the app saves on this origin (`novadeck.theme-boot`), so a phone set to dark in
// Novadeck doesn't open on a light loader, nor flash one. Only the scheme: the loader is drawn in
// Coolant, the app's default look, whatever theme the app uses. With no record, or "system", the
// stylesheet and the browser's bar follow the system's scheme.
const bars = { light: "#e4e2dd", dark: "#111316" } as const

try {
  const saved: unknown = JSON.parse(localStorage.getItem("novadeck.theme-boot") ?? "null")
  const scheme = (saved as { scheme?: unknown } | null)?.scheme
  if (scheme === "light" || scheme === "dark") {
    const root = document.documentElement
    root.dataset["scheme"] = scheme
    root.style.colorScheme = scheme
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = bars[scheme]
  }
} catch {
  // Storage is unavailable or the record is corrupt: the system's scheme applies.
}
export {}
