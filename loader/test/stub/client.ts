// SPDX-License-Identifier: GPL-3.0-or-later
// A stand-in for `/client.js` (client/API.md, version 1), for the loader's tests before and
// beside the real one: it speaks plain HTTP to the stub server's `/__stub/*` instead of the
// channel, but keeps the API's shape, its pin rule and its IndexedDB name.

export const apiVersion = 1
export const channelVersions: readonly number[] = [1]

class LinkError extends Error {
  constructor(
    readonly kind: string,
    readonly ending?: { code: number; reason: string; advice: string; retryAfterMs?: number },
  ) {
    super(kind)
  }
}

const database = "novadeck-link"

const withStore = async <T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(database, 1)
    } catch {
      // A browser that won't open it at all: `storage`, as the real client says.
      return reject(new LinkError("storage"))
    }
    request.onupgradeneeded = () => request.result.createObjectStore("kv")
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new LinkError("storage"))
  })
  db.onversionchange = () => db.close()
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = act(db.transaction("kv", mode).objectStore("kv"))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}
const get = <T>(key: string) => withStore<T | undefined>("readonly", (s) => s.get(key))
const set = (key: string, value: unknown) => withStore("readwrite", (s) => s.put(value, key))
const drop = (key: string) => withStore("readwrite", (s) => s.delete(key))

type State = "connecting" | "waiting" | "ready"

const call = async (path: string, body?: unknown, signal?: AbortSignal): Promise<Response> => {
  try {
    return await fetch(`/__stub/${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (signal?.aborted) throw new LinkError("aborted")
    throw new LinkError("network", { code: 1006, reason: "", advice: "reconnect" })
  }
}

// "Prepare": waits while the stub host is away, as a guest waits at the relay.
const prepare = async (signal: AbortSignal | undefined, onState?: (state: State) => void): Promise<void> => {
  onState?.("connecting")
  let told = false
  for (;;) {
    if (signal?.aborted) throw new LinkError("aborted")
    const host = (await (await call("host", undefined, signal)).json()) as { here: boolean; close?: { code: number; reason: string; advice: string } }
    if (host.close) throw new LinkError("ended", host.close)
    if (host.here) break
    if (!told) onState?.("waiting")
    told = true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  onState?.("ready")
}

export const deleteStorage = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(database)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })

/** What's kept for a slot, read without a guest (client/API.md, `stored`). */
export async function stored(options: { slot: string; origin?: string }) {
  const pin = await get<string>(`pin:${options.slot}`)
  const device = (await get<{ id: string; state: "active" | "pending"; name: string; createdAt: number }>("device")) ?? null
  return { pinned: pin !== undefined, device }
}

export async function openGuest(options: { slot: string; origin?: string; hostKey?: string }) {
  const { slot } = options
  const pin = await get<string>(`pin:${slot}`)
  if (pin && options.hostKey && pin !== options.hostKey) throw new LinkError("pin-mismatch")
  const hostKey = options.hostKey ?? pin
  if (!hostKey) throw new LinkError("unpaired")
  const handshake = async (signal?: AbortSignal) => {
    const answer = (await (await call("handshake", { hostKey }, signal)).json()) as { ok: boolean; unreadable?: boolean }
    // The computer is at the slot but can't read message 1 (its key changed): client 2491b85+.
    if (answer.unreadable) throw new LinkError("handshake")
    // The relay's refusal of the knock: `not-this-relay`, as the real client says it since 12-09.
    if (!answer.ok) throw new LinkError("ended", { code: 4002, reason: "unknown-phone", advice: "not-this-relay" })
    if (!(await get(`pin:${slot}`))) await set(`pin:${slot}`, hostKey)
  }
  const device = () => get<{ id: string; state: "active" | "pending"; name: string; createdAt: number; code?: string }>("device").then((d) => d ?? null)
  /** Whether the computer holds the key; a `hello` whose answer never came ends the connection. */
  const hello = async (id: string, signal?: AbortSignal): Promise<boolean> => {
    const answer = (await (await call("hello", { id }, signal)).json()) as { ok: boolean; lost?: boolean }
    if (answer.lost) throw new LinkError("ended", { code: 4008, reason: "lost", advice: "reconnect" })
    return answer.ok
  }
  return {
    slot,
    origin: options.origin ?? location.origin,
    get pinned() {
      return pin === hostKey
    },
    device,
    async signIn(o: { code: string; name: string; signal?: AbortSignal; onState?: (s: State) => void }) {
      // As the real guest: a pending key for this same code is asked about first, and a new
      // code drops a pending key unasked, since a fresh code gets a fresh key.
      const earlier = await device()
      if (earlier?.state === "pending" && earlier.code === o.code) {
        await prepare(o.signal, o.onState)
        await handshake(o.signal)
        if (await hello(earlier.id, o.signal)) {
          const active = { ...earlier, state: "active" as const }
          await set("device", active)
          return { ok: true, device: active }
        }
      } else if (earlier?.state === "pending") await drop("device")
      await prepare(o.signal, o.onState)
      await handshake(o.signal)
      const answer = (await (await call("sign-in", { code: o.code, name: o.name }, o.signal)).json()) as { ok: boolean; reason?: string; id?: string; lost?: boolean; words?: string }
      // The computer registered the key, and its answer never came: the key stays pending.
      if (answer.lost) {
        await set("device", { id: answer.id!, state: "pending" as const, name: o.name, createdAt: Date.now(), code: o.code })
        throw new LinkError("ended", { code: 4008, reason: "lost", advice: "reconnect" })
      }
      // A refused code's key is dropped.
      if (!answer.ok && (await device())?.state === "pending") await drop("device")
      if (!answer.ok) return { ok: false, reason: answer.reason ?? "code", ...(answer.words === undefined ? {} : { words: answer.words }) }
      const made = { id: answer.id!, state: "active" as const, name: o.name, createdAt: Date.now() }
      await set("device", made)
      return { ok: true, device: made }
    },
    // The real guest's four outcomes: a pending key is settled by the computer's `hello`.
    async settle(o: { signal?: AbortSignal; onState?: (s: State) => void } = {}) {
      try {
        const mine = await device()
        if (!mine) return { outcome: "error" as const, kind: "unpaired" }
        if (mine.state === "active") return { outcome: "paired" as const, device: mine }
        await prepare(o.signal, o.onState)
        await handshake(o.signal)
        if (!(await hello(mine.id, o.signal))) {
          await drop("device")
          return { outcome: "rejected" as const, reason: "unknown" as const }
        }
        const active = { ...mine, state: "active" as const }
        await set("device", active)
        return { outcome: "paired" as const, device: active }
      } catch (error) {
        if (!(error instanceof LinkError)) throw error
        if ((error.kind === "ended" || error.kind === "network") && error.ending) return { outcome: "pending" as const, ending: error.ending }
        return { outcome: "error" as const, kind: error.kind }
      }
    },
    async fetchBuild(o: {
      onManifest?: (signed: null) => Promise<void>
      signal?: AbortSignal
      have?: (file: { path: string; sha256: string; size: number; headers: Record<string, string> }) => boolean | Promise<boolean>
      onState?: (s: State) => void
      onProgress?: (done: number, total: number) => void
    } = {}) {
      const mine = await device()
      if (!mine) throw new LinkError("unpaired")
      await prepare(o.signal, o.onState)
      await handshake(o.signal)
      const hello = (await (await call("hello", { id: mine.id }, o.signal)).json()) as { ok: boolean }
      // The computer's own refusal, inside the channel: the real guest drops the key, keeps the pin.
      if (!hello.ok) {
        await drop("device")
        throw new LinkError("unpaired")
      }
      await o.onManifest?.(null)
      const manifest = (await (await call("manifest", undefined, o.signal)).json()) as {
        files: { path: string; sha256: string; size: number; headers: Record<string, string> }[]
      }
      const files = new Map<string, Uint8Array>()
      let done = 0
      for (const file of manifest.files) {
        if (!(await o.have?.(file))) {
          files.set(file.path, new Uint8Array(await (await call(`file?path=${encodeURIComponent(file.path)}`, undefined, o.signal)).arrayBuffer()))
        }
        o.onProgress?.(++done, manifest.files.length)
      }
      return { manifest, files }
    },
    async forget() {
      await drop("device")
      await drop(`pin:${slot}`)
    },
  }
}
