// SPDX-License-Identifier: GPL-3.0-or-later
// Numbers both ends rely on belong to the channel version (design §2): changing one makes a new
// version. The rest are one end's own policy.

const KiB = 1024
const MiB = 1024 * KiB

/** Default guest offer and non-pool host versions. Pool hosts may also select 2. */
export const channelVersions: readonly number[] = [1]
export const oldestSafeVersion = 1

// Part of channel version 1.
export const beatMs = 20_000
export const windowBytes = 1 * MiB
export const creditStep = 256 * KiB

// Contract 1 (relay): receipts every 256 KiB, the cap's floor.
export const receiptStep = 256 * KiB
export const minimumCap = 2 * (windowBytes + receiptStep) // 2.5 MiB

// Each end's own policy.
export const host = {
  nonceEveryTicks: 5,
  answerDeadlineMs: 120_000,
  silenceMs: 60_000,
  /** From dialing `/v1/data` to the relay's `ready`: the relay splices as the dial lands. */
  readyDeadlineMs: 10_000,
  // A real guest sends its offer, Noise, mode and proof back to back, so a connection that hasn't
  // authenticated after these holds a pair for nothing (the bootstrap flood, review 12-09).
  modeDeadlineMs: 5_000,
  proofDeadlineMs: 5_000,
  maxConnections: 32,
  /** Connections not yet authenticated, at most: past it the oldest is closed for the new one. */
  maxPending: 8,
  wirePerDevice: 4,
  /** Bound bootstrap connections per device: past it, binding another closes the device's oldest
   *  (4008 `replaced`). As many as wire's, for as many tabs fetching a build at once; a device
   *  then holds at most 8 of a slot's 32 pairs. */
  bootstrapPerDevice: 4,
  aggregateBudget: 256 * MiB,
  /** The host's receive limit for one data message: what the runner receives today. */
  maxReceive: 256 * KiB,
} as const

export const guest = {
  silenceMs: 50_000,
  lateGraceMs: 10_000,
  /** Default receive limit for one message from the host, when the page doesn't say. */
  maxReceive: 40 * MiB,
  bootstrapMaxReceive: 40 * MiB,
  /** The largest build `fetchBuild` takes: checked against the manifest before any file is
   *  fetched, as the loader takes no more (contract 3). */
  buildMaxFiles: 4096,
  buildMaxBytes: 256 * MiB,
  /** A file's answer is one message (a `u32`, a header of up to 64 KiB, the body), so a file is at
   *  most this, as the runner caps it. */
  buildMaxFile: 40 * MiB - 64 * 1024 - 4,
} as const

/** Contract 2 §2.10: page.manifest's answer carries the manifest as its body, up to this. */
export const manifestMax = 4 * MiB

export const localBuffer = 256 * KiB
export const noProgressMs = 60_000
export const reassemblyMs = 60_000

export const Close = {
  normal: 1000,
  away: 1001,
  offline: 4000,
  busy: 4001,
  unknownPhone: 4002,
  notThisRelay: 4003,
  replaced: 4004,
  update: 4005,
  limit: 4006,
  drained: 4007,
  lost: 4008,
} as const
