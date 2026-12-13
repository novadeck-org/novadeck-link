// SPDX-License-Identifier: GPL-3.0-or-later
// Run the shipped browser guest in Node with a separate database per test.
// A second phone can use its own database even during overlapping requests.
import "fake-indexeddb/auto"
import { AsyncLocalStorage } from "node:async_hooks"
import { beforeEach, afterEach } from "node:test"
import { BroadcastChannel as NodeChannel } from "node:worker_threads"
import { VirtualClock } from "./sim.ts"
import { trackStorage } from "./idb-clock.ts"

// A virtual timer must resume on the phone that scheduled it.
const schedule = VirtualClock.prototype.schedule
VirtualClock.prototype.schedule = function (fn, ms, owner) {
  return schedule.call(this, AsyncLocalStorage.bind(fn), ms, owner)
}

const stores = new AsyncLocalStorage<IDBFactory>()
const channels = new Set<NodeChannel>()
let primary = indexedDB
Object.defineProperty(globalThis, "indexedDB", { configurable: true, get: () => stores.getStore() ?? primary })
Object.assign(globalThis, { BroadcastChannel: class extends NodeChannel {
  constructor(name: string) {
    super(stores.getStore() ? "second:" + name : name)
    channels.add(this)
    this.unref()
  }
} })

export function newPhone() {
  const store = new IDBFactory()
  return <T>(run: () => T) => stores.run(store, run)
}

function closeChannels() {
  for (const channel of channels) channel.close()
  channels.clear()
}

let restore = () => {}
export function resetPhone() {
  closeChannels()
  restore()
  primary = new IDBFactory()
  const page = new EventTarget()
  Object.assign(globalThis, { document: page, addEventListener: page.addEventListener.bind(page),
    removeEventListener: page.removeEventListener.bind(page) })
  restore = trackStorage()
}
resetPhone()
beforeEach(resetPhone)
afterEach(closeChannels)
