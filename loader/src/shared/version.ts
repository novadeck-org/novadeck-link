// SPDX-License-Identifier: GPL-3.0-or-later
// What the loader reads from the relay's `/version` (design §3). Field names follow the relay's
// PROTOCOL.md contract 1 §1.10 (`layout`, `slot`, `channels`, `configured`, `drained`); this is the one place that reads them.

import type { RelayPolicy } from "./signed.ts"

export type RelayVersion = {
  /** "single" when one plain origin serves one computer, bound to a slot; else "per-slot". */
  readonly origin: "single" | "per-slot"
  readonly policy: Pick<RelayPolicy, "revision" | "mode"> | null
  readonly configured: boolean
  readonly drained: boolean
  /** In single-origin mode, the slot the relay is bound to, or null before the first host. */
  readonly boundSlot: string | null
  /** The channel versions the relay's loader speaks. */
  readonly channelVersions: readonly number[]
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}

/** The bound slot `/version` names: a slot, null for none yet or per-slot mode. */
export const boundSlotOf = (value: unknown): string | null => {
  const slot = record(value)["slot"]
  return typeof slot === "string" && slot.length > 0 ? slot : null
}

/** `/version` as the loader needs it, or undefined when it isn't one. */
export const readVersion = (value: unknown): RelayVersion | undefined => {
  const v = record(value)
  if (typeof v["configured"] !== "boolean") return undefined
  const boundSlot = boundSlotOf(v)
  const single = v["layout"] === "single"
  const versions = Array.isArray(v["channels"]) ? v["channels"].filter((n): n is number => Number.isInteger(n)) : []
  const raw = record(v["policy"])
  const { mode, revision } = raw
  const policy = typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 &&
    (mode === "any" || mode === "release" || (Array.isArray(mode) && mode.every(id => typeof id === "string")))
    ? { revision, mode: mode as RelayPolicy["mode"] } : null
  return {
    policy,
    origin: single ? "single" : "per-slot",
    configured: v["configured"],
    drained: v["drained"] === true,
    boundSlot,
    channelVersions: versions,
  }
}
