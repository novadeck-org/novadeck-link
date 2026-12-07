// SPDX-License-Identifier: GPL-3.0-or-later
// The single-origin cleanup (design §1): when the relay's bound slot changes, this origin's
// IndexedDB, Cache Storage and service worker caches are deleted before any build runs. Another
// tab holding a database open blocks the deletion; the person is asked to close it, and nothing
// starts until it's done.
import { clientDatabases } from "./client-api.ts"

const boundKey = "nd-bound-slot"

/** The bound slot this origin's storage belongs to, as the loader last saw it. */
export const keptBoundSlot = (): string | null => {
  try {
    return localStorage.getItem(boundKey)
  } catch {
    return null
  }
}

export const keepBoundSlot = (slot: string): void => {
  try {
    localStorage.setItem(boundKey, slot)
  } catch {
    // Without storage the service worker's own record still carries it.
  }
}

const deleteDatabase = (name: string, onBlocked: () => void): Promise<void> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error ?? new Error(`couldn't delete ${name}`))
    // The request stays pending, and succeeds once the other tab lets go.
    request.onblocked = () => onBlocked()
  })

/** Deletes everything this origin keeps. `onBlocked` runs while another tab holds a database. */
export const deleteEverything = async (onBlocked: () => void): Promise<void> => {
  const names = new Set<string>(clientDatabases)
  try {
    for (const info of await indexedDB.databases()) if (info.name) names.add(info.name)
  } catch {
    // An engine without `databases()` gets the names the loader knows.
  }
  for (const name of names) await deleteDatabase(name, onBlocked)
  for (const name of await caches.keys()) await caches.delete(name)
  try {
    localStorage.clear()
  } catch {
    // Nothing to clear.
  }
}
