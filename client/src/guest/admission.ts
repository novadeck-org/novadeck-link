// SPDX-License-Identifier: GPL-3.0-or-later
// One instance per channel 2 transcript. A decrypted view alone is not
// evidence that the runner accepted the device or the wire revision.
import { equal } from "../bytes.ts"
import type { SecureChannel } from "../channel.ts"
import { Close } from "../constants.ts"
import type { PinSet } from "../pins.ts"
import { LinkError } from "./error.ts"
import { commitPins, machineName, type DeviceRow, type PinSource } from "./pin-store.ts"
import { checked, type Vault } from "./vault.ts"

export class Admission {
  readonly #vault: Vault
  readonly #channel: SecureChannel
  #proof?: DeviceRow
  #initial?: PinSet
  #pending: PinSet | undefined
  #accepted = false
  #answered: boolean | undefined
  #writing = false
  #source?: PinSource

  constructor(vault: Vault, channel: SecureChannel) {
    this.#vault = vault
    this.#channel = channel
  }

  sent(row: DeviceRow) { this.#proof = row }

  answer() { this.#answered ??= !!this.#initial }

  get accepted() { return this.#accepted }

  receive(view: PinSet) {
    if (!this.#proof || !equal(view.add[0]!.hostKey, this.#vault.key)) {
      this.#channel.close(Close.limit, "protocol")
      return
    }
    if (!this.#initial) this.#initial = view
    else {
      this.#pending = view
      if (this.#source && !this.#writing) void this.#flush().catch(() => {})
    }
  }

  fail(): never {
    this.#channel.close(Close.limit, "protocol")
    throw new LinkError("protocol")
  }

  async accept(row: DeviceRow, runnerId?: string, name?: string): Promise<void> {
    const { slot, origin, generation, key: hostKey } = this.#vault
    if (!generation || this.#source || this.#accepted || !this.#answered || this.#channel.ended || this.#proof !== row || !this.#initial ||
        (runnerId !== undefined && runnerId !== this.#initial.add[0]!.runnerId)) return this.fail()
    if (!this.#vault.signingOut) {
      this.#source = { slot, origin, generation, hostKey, device: { id: row.id, publicKey: row.publicKey } }
      await this.#flush(this.#initial, runnerId === undefined ? undefined : machineName(name) ? name : null)
    }
    this.#accepted = true
  }

  async #flush(initial?: PinSet, name?: string | null) {
    this.#writing = true
    try {
      const current = () => this.#channel.ended === null
      const source = this.#source!
      const attemptId = this.#proof!.attemptId
      if (initial) await checked(commitPins({ ...source, ...(attemptId && { attemptId }), ...(name !== undefined && { name }) }, initial, current))
      while (this.#pending && current()) {
        const next = this.#pending
        this.#pending = undefined
        await checked(commitPins(source, next, current))
      }
    } catch (error) {
      this.#channel.close(Close.limit, error instanceof LinkError && error.kind === "storage" ? "storage" : "protocol")
      throw error
    } finally { this.#writing = false }
  }
}
