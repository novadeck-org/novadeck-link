// SPDX-License-Identifier: GPL-3.0-or-later
// The loader's side of the service worker: registering it for `/app/`, asking it things, and
// handing it a fetched build.
import { buildIdOf, readManifest, sha256Hex, type Manifest } from "../shared/manifest.ts"
import type { FromWorker, ToWorker, WorkerState } from "../shared/worker-messages.ts"

export const buildCache = (id: string): string => `nd-build-${id}`

/** The computer's build can't be activated: malformed, a hash that doesn't check, no policy. */
export class BuildRefused extends Error {}

const activeOf = (registration: ServiceWorkerRegistration, ms: number): Promise<ServiceWorker> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the service worker never activated")), ms)
    const done = (worker: ServiceWorker) => {
      clearTimeout(timer)
      resolve(worker)
    }
    const watch = (worker: ServiceWorker | null) => {
      if (!worker) return
      if (worker.state === "activated") return done(worker)
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated") done(worker)
        else if (worker.state === "redundant" && registration.active) done(registration.active)
      })
    }
    if (registration.active && !registration.installing && !registration.waiting) return done(registration.active)
    watch(registration.installing ?? registration.waiting)
    registration.addEventListener("updatefound", () => watch(registration.installing))
  })

/** Registers `/sw.js` for `/app/` and waits for it to be active; throws when it can't be. */
export const ensureWorker = async (): Promise<ServiceWorker> => {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/app/", updateViaCache: "none" })
  return activeOf(registration, 20_000)
}

export const ask = (worker: ServiceWorker, message: ToWorker, ms = 60_000): Promise<FromWorker> =>
  new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => reject(new Error("the service worker didn't answer")), ms)
    channel.port1.onmessage = (event) => {
      clearTimeout(timer)
      resolve(event.data as FromWorker)
    }
    worker.postMessage(message, [channel.port2])
  })

export const statusOf = async (worker: ServiceWorker): Promise<WorkerState> => {
  const reply = await ask(worker, { type: "status" }, 10_000)
  if (reply.type !== "status") throw new Error("the service worker said something else")
  return reply.state
}

/** The current build's manifest, read from where the worker keeps it, for `have`. */
const currentFiles = async (current: string | null): Promise<Map<string, string>> => {
  const byPath = new Map<string, string>()
  if (!current) return byPath
  const kept = await (await caches.open("nd-loader-state")).match("/__nd/state")
  if (!kept) return byPath
  try {
    const state = (await kept.json()) as { builds?: Record<string, Manifest> }
    for (const file of state.builds?.[current]?.files ?? []) byPath.set(file.path, file.sha256)
  } catch {
    // Nothing reusable, then.
  }
  return byPath
}

export type Fetched = {
  readonly manifest: unknown
  readonly files: ReadonlyMap<string, Uint8Array>
}

/**
 * Puts a fetched build in its own cache and asks the worker to make it current. Files the
 * current build already holds with the same hash are copied over rather than fetched; `fetch`
 * gets the predicate for that. Returns the build's id, or throws with the worker's reason.
 */
export const install = async (
  worker: ServiceWorker,
  state: WorkerState,
  fetchBuild: (have: (file: { path: string; sha256: string }) => boolean) => Promise<Fetched>,
  where: { mode: "single" | "per-slot"; boundSlot: string | null },
): Promise<string> => {
  const reusable = await currentFiles(state.current)
  const build = await fetchBuild((file) => reusable.get(file.path) === file.sha256)
  const manifest = readManifest(build.manifest)
  if (typeof manifest === "string") throw new BuildRefused(`The computer's build is malformed: ${manifest}.`)
  const id = await buildIdOf(manifest)
  if (id !== state.current) {
    // A cache this install makes is its own to drop if the build is refused; one that was already
    // there may be a build an open tab still runs.
    const made = !(await caches.has(buildCache(id)))
    const cache = await caches.open(buildCache(id))
    const old = state.current ? await caches.open(buildCache(state.current)) : undefined
    try {
      for (const file of manifest.files) {
        const key = `/app/${file.path}`
        const fetched = build.files.get(file.path)
        if (fetched) {
          if ((await sha256Hex(fetched)) !== file.sha256) throw new BuildRefused(`Wrong hash for ${file.path}.`)
          await cache.put(key, new Response(fetched as Uint8Array<ArrayBuffer>))
          continue
        }
        const kept = await old?.match(key)
        if (!kept) throw new BuildRefused(`Missing ${file.path}.`)
        await cache.put(key, kept)
      }
    } catch (error) {
      if (made) await caches.delete(buildCache(id)).catch(() => undefined)
      throw error
    }
  }
  const reply = await ask(worker, { type: "activate", id, manifest: build.manifest, ...where })
  if (reply.type !== "activated") throw new BuildRefused(reply.type === "refused" ? reply.reason : "The service worker refused it.")
  return id
}
