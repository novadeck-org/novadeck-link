// SPDX-License-Identifier: GPL-3.0-or-later
// The single-origin cleanup (design §1): when the relay's bound slot is one this phone holds no pin
// for, this origin's IndexedDB, Cache Storage and service worker caches are deleted before any
// build runs. Another tab holding a database open blocks the deletion; the person is asked to
// close it, and nothing starts until it's done.
import { clientDatabases } from "./client-api.ts"

/** Whether this origin keeps anything a build or the client wrote: a database, a build's cache, or
 *  a current build. The worker's own state cache alone doesn't count; it exists once it has run. */
export const holdsData = async (current: string | null): Promise<boolean> => {
  if (current !== null) return true
  try {
    if (localStorage.length > 0) return true
  } catch {
    // No localStorage: nothing kept there.
  }
  // An engine that can't say counts as holding some.
  try {
    if ((await indexedDB.databases()).length > 0) return true
    return (await caches.keys()).some((name) => name !== "nd-loader-state")
  } catch {
    return true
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
