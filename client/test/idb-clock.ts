// SPDX-License-Identifier: GPL-3.0-or-later
// The simulated relay's deadlines must not run while a real IDB request
// is still queued in the browser or a real transaction is committing.
const pending = new Set<Promise<void>>()

function track(target: EventTarget, events: string[]) {
  const operation = new Promise<void>(resolve => {
    for (const event of events) target.addEventListener(event, () => resolve(), { once: true })
  })
  pending.add(operation)
  void operation.then(() => pending.delete(operation))
}

export const waitForStorage = async () => {
  while (pending.size) await Promise.all(pending)
}

export function trackStorage(delayMs = 0) {
  const open = indexedDB.open.bind(indexedDB)
  const transaction = IDBDatabase.prototype.transaction
  indexedDB.open = (...args) => {
    const req = open(...args)
    track(req, ["success", "error", "blocked"])
    if (delayMs) {
      // Hold delivery of onsuccess, exactly as if an open took longer.
      let handler: IDBOpenDBRequest["onsuccess"] = null
      Object.defineProperty(req, "onsuccess", { set: value => { handler = value } })
      req.addEventListener("success", event => {
        const delayed = new Promise<void>(resolve => setTimeout(() => {
          handler?.call(req, event)
          resolve()
        }, delayMs))
        pending.add(delayed)
        void delayed.then(() => pending.delete(delayed))
      })
    }
    return req
  }
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = transaction.apply(this, args)
    track(tx, ["complete", "abort"])
    return tx
  }
  return () => {
    indexedDB.open = open
    IDBDatabase.prototype.transaction = transaction
  }
}
