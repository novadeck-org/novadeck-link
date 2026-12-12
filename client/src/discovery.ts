// SPDX-License-Identifier: GPL-3.0-or-later
// Path selection only. Configuration, binding, drain and policy still gate the dial.
type Route = { protocol: "r1" } | { protocol: "r2"; maxHosts: number } | { error: "update-relay" }

const distinct = (list: unknown, valid: (value: unknown) => boolean): list is unknown[] =>
  Array.isArray(list) && list.length > 0 && new Set(list).size === list.length && list.every(valid)

/** Invalid discovery never authorizes a fallback, even when r1 is listed. */
export const relayRoute = (status: number, body: unknown): Route | null => {
  if (status !== 200 || !body || typeof body !== "object" || Array.isArray(body)) return null
  const { relay, protocols, channels, maxHosts } = body as Record<string, unknown>
  if (relay !== "novadeck-link") return null
  if (!distinct(protocols, (p) => typeof p === "string" && /^r[1-9][0-9]*$/.test(p))) return null
  if (!distinct(channels, (c) => typeof c === "number" && Number.isInteger(c) && c >= 1 && c <= 65535)) return null
  if ("maxHosts" in body) {
    if (typeof maxHosts !== "number" || !Number.isInteger(maxHosts) || maxHosts < 1 || maxHosts > 65) return null
    if (protocols.includes("r2")) return { protocol: "r2", maxHosts }
  } else if (protocols.includes("r2")) return null
  if (protocols.length === 1 && protocols[0] === "r1") return "maxHosts" in body ? null : { protocol: "r1" }
  return { error: "update-relay" }
}
