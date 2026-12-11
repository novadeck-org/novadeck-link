// SPDX-License-Identifier: GPL-3.0-or-later
// The loader takes the scheme the app was last shown in on this phone, as the app's own
// theme-boot.js reads it from the record it saves on this origin (`novadeck.theme-boot`), so a
// phone set to dark in Novadeck doesn't open on a light loader. Only the scheme: the loader is
// drawn in Coolant, the app's default look, whatever theme the app uses. With no record, or
// "system", the stylesheet follows the system's scheme.
export const applyScheme = (): void => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem("novadeck.theme-boot") ?? "null")
    const scheme = (saved as { scheme?: unknown } | null)?.scheme
    if (scheme === "light" || scheme === "dark") {
      document.documentElement.dataset["scheme"] = scheme
      document.documentElement.style.colorScheme = scheme
    }
  } catch {
    // Storage is unavailable or the record is corrupt: the system's scheme applies.
  }
}
