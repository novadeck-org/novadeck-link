// SPDX-License-Identifier: GPL-3.0-or-later
// The relay's pair rate (contract 1 §1.5): per direction, the bytes of the current second and the 9
// before it, plus the message at hand, may not pass `rate × 10 + burst`. Both roles pace their own
// direction against the same rule, with a margin on both terms.
import type { Clock } from "./relay.ts"

export type RelayRate = { readonly rate: number; readonly burst: number }

/** The share of the relay's allowance an end lets itself use. */
export const paceMargin = 0.9
const windowMs = 10_000

/**
 * Counts every binary byte this end writes over the last 10 s, a sliding window that always
 * covers the relay's whole-second one (9–10 s long). Short bursts go at full speed; a sustained
 * transfer averages `0.9 × (rate + burst / 10)`, in waves as old bytes leave the window.
 */
export class Pacer {
  readonly budget: number
  readonly #clock: Clock
  readonly #log: { at: number; n: number }[] = []
  #head = 0
  #sum = 0

  constructor(limits: RelayRate, clock: Clock, margin = paceMargin) {
    this.budget = Math.floor(margin * (limits.rate * 10 + limits.burst))
    this.#clock = clock
  }

  #expire(now: number): void {
    while (this.#head < this.#log.length && this.#log[this.#head]!.at <= now - windowMs) this.#sum -= this.#log[this.#head++]!.n
    if (this.#head > 1024 && this.#head * 2 > this.#log.length) {
      this.#log.splice(0, this.#head)
      this.#head = 0
    }
  }

  /** Bytes that may be written now. */
  room(): number {
    this.#expire(this.#clock.now())
    return this.budget - this.#sum
  }

  /** Count bytes written (every binary message, control frames included: they are never held). */
  spend(n: number): void {
    const now = this.#clock.now()
    this.#expire(now)
    const last = this.#log[this.#log.length - 1]
    if (last !== undefined && this.#log.length > this.#head && last.at === now) last.n += n
    else this.#log.push({ at: now, n })
    this.#sum += n
  }

  /** Milliseconds until `n` bytes fit; 0 when they fit now. */
  waitFor(n: number): number {
    const now = this.#clock.now()
    this.#expire(now)
    let over = this.#sum + Math.min(n, this.budget) - this.budget
    if (over <= 0) return 0
    for (let i = this.#head; i < this.#log.length; i++) {
      over -= this.#log[i]!.n
      if (over <= 0) return Math.max(1, this.#log[i]!.at + windowMs - now + 1)
    }
    return windowMs
  }
}
