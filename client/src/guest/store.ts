// SPDX-License-Identifier: GPL-3.0-or-later
// The guest's records: per-slot host-key pins and per-origin device keys, in IndexedDB.
// No handle is held across calls, so `indexedDB.deleteDatabase` is never blocked by client.js.

export const databaseName = "novadeck-link"
/** The schema version of client.js's own database. */
export const schemaVersion = 1

export type PinRecord = { readonly slot: string; readonly hostKey: Uint8Array; readonly pinnedAt: number }

export type DeviceRecord = {
  readonly id: string
  readonly origin: string
  readonly state: "active" | "pending"
  readonly name: string
  readonly createdAt: number
  readonly publicKey: Uint8Array
  /** Non-extractable ECDSA P-256 key. */
  readonly privateKey: CryptoKey
  /** SHA-256 of the code a pending key was made for (so a retry of the same code reuses it). */
  readonly codeHash?: Uint8Array
}

export interface GuestStorage {
  getPin(slot: string): Promise<PinRecord | undefined>
  setPin(record: PinRecord): Promise<void>
  deletePin(slot: string): Promise<void>
  devices(origin: string): Promise<DeviceRecord[]>
  putDevice(record: DeviceRecord): Promise<void>
  deleteDevice(id: string): Promise<void>
}

export const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })

type Schema = { version?: number; upgrade?: (tx: IDBTransaction) => void }

const open = (schema: Schema): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = schema.version === undefined ? indexedDB.open(databaseName) : indexedDB.open(databaseName, schema.version)
    let blocked = false
    req.onupgradeneeded = (event) => {
      // A blocked request cannot be cancelled. Prevent a late upgrade after the caller failed.
      if (blocked || (schema.upgrade && event.oldVersion !== 1)) return req.transaction!.abort()
      const db = req.result
      if (event.oldVersion < 1) {
        db.createObjectStore("pins", { keyPath: "slot" })
        const devices = db.createObjectStore("devices", { keyPath: "id" })
        devices.createIndex("origin", "origin")
      }
      schema.upgrade?.(req.transaction!)
    }
    req.onsuccess = () => {
      const db = req.result
      if (blocked) return db.close()
      // Another tab deleting or upgrading the database: let it.
      db.onversionchange = () => db.close()
      resolve(db)
    }
    req.onerror = () => reject(req.error)
    req.onblocked = () => {
      blocked = true
      reject(new Error("blocked"))
    }
  })

export const run = async <T>(
  stores: string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => Promise<T>,
  schema: Schema = { version: schemaVersion },
): Promise<T> => {
  const db = await open(schema)
  try {
    // A write answers only once it's on disk ("strict"), not merely handed to the system, which is
    // all some engines promise by default: the pin and a pending key are written before a pairing
    // code is spent, and must outlive a crash or a power cut right after.
    const tx = mode === "readonly" ? db.transaction(stores, mode) : db.transaction(stores, mode, { durability: "strict" })
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error("aborted"))
    })
    try {
      const result = await body(tx)
      await done
      return result
    } catch (error) {
      // A failed guard after an earlier put must abort the whole transaction.
      try { tx.abort() } catch { /* already finished */ }
      await done.catch(() => {})
      throw error
    }
  } finally {
    db.close()
  }
}

export const indexedDbStorage = (): GuestStorage => ({
  getPin: (slot) => run(["pins"], "readonly", (tx) => request(tx.objectStore("pins").get(slot)) as Promise<PinRecord | undefined>),
  setPin: (record) => run(["pins"], "readwrite", async (tx) => void (await request(tx.objectStore("pins").put(record)))),
  deletePin: (slot) => run(["pins"], "readwrite", async (tx) => void (await request(tx.objectStore("pins").delete(slot)))),
  devices: (origin) =>
    run(["devices"], "readonly", (tx) => request(tx.objectStore("devices").index("origin").getAll(origin)) as Promise<DeviceRecord[]>),
  putDevice: (record) => run(["devices"], "readwrite", async (tx) => void (await request(tx.objectStore("devices").put(record)))),
  deleteDevice: (id) => run(["devices"], "readwrite", async (tx) => void (await request(tx.objectStore("devices").delete(id)))),
})

/** For tests and pages without IndexedDB: nothing persists. */
export const memoryStorage = (): GuestStorage => {
  const pins = new Map<string, PinRecord>()
  const devices = new Map<string, DeviceRecord>()
  return {
    getPin: async (slot) => pins.get(slot),
    setPin: async (record) => void pins.set(record.slot, record),
    deletePin: async (slot) => void pins.delete(slot),
    devices: async (origin) => [...devices.values()].filter((d) => d.origin === origin),
    putDevice: async (record) => void devices.set(record.id, record),
    deleteDevice: async (id) => void devices.delete(id),
  }
}

export const deleteStorage = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(databaseName)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
