// SPDX-License-Identifier: GPL-3.0-or-later
// Loaded only after a failed attempt. Return just the untried batches,
// preserving preference order; never route a code, proof or prepared socket.
import type { LinkError } from "./error.ts"

export function remaining<T>(error: LinkError, relay: "r1" | "r2", offered: T[], selected: T | undefined, rest: T[][]): T[][] {
  const end = error.ending
  if (end?.retryAfterMs !== undefined || (end && ["unpaired", "moved", "paused", "retry-after"].includes(end.advice))) throw error
  if (relay === "r1") {
    if (selected || end?.code !== 4002 || end.reason !== "unknown-phone") throw error
    return rest
  }
  if (selected) {
    if (!["ended", "host-refused", "handshake", "protocol", "retired"].includes(error.kind)) throw error
    const others = offered.filter(host => host !== selected)
    return others.length ? [others, ...rest] : rest
  }
  if (end?.code === 4000 && end.reason === "offline") return rest
  if (end?.code !== 4001) throw error
  const reason = end.reason.split(" ")[0]
  if (reason === "pairs" || reason === "full") return rest
  if (reason !== "busy" && reason !== "timeout") throw error
  if (offered.length === 1) return rest
  const half = Math.ceil(offered.length / 2)
  return [offered.slice(0, half), offered.slice(half), ...rest]
}
