// SPDX-License-Identifier: GPL-3.0-or-later
// The loader's side of the service worker: registering it for `/app/`, asking it things, and
// handing it a fetched build.
import { buildIdOf, readManifest, sha256Hex } from "../shared/manifest.ts"
import type { SignedEnvelope } from "../shared/signed.ts"
import type { FromWorker, ToWorker, WorkerState } from "../shared/worker-messages.ts"

export const buildCache = (id: string): string => `nd-build-${id}`

/** The computer's build can't be activated: malformed, a hash that doesn't check, no policy. */
export class BuildRefused extends Error {
  readonly code: "policy" | "invalid"
  constructor(message: string, code: "policy" | "invalid" = "invalid") {
    super(message)
    this.code = code
  }
}

/** Restore an app window after worker adoption. The active worker consumes the one-use token
 * and binds the navigation to a manifest it verified under its own policy. */
export function resumeTarget(fragment: string, origin: string): URL | undefined {
  const values = new URLSearchParams(fragment.slice(1))
  const token = values.get("token")
  const path = values.get("path")
  if (!token || !/^[0-9a-f-]{36}$/.test(token) || !path?.startsWith("/app/")) return
  const url = new URL(path, origin)
  if (url.origin !== origin || !url.pathname.startsWith("/app/")) return
  url.searchParams.set("__nd_resume", token)
  return url
}

export class UpdateTimeout extends Error {}

/** Check the active script immediately and each replacement when it activates. The deadline
 * includes registration and status: an offline or wedged update must always release the screen. */
export function ensureWorker(revision: number): Promise<{ worker: ServiceWorker; state: WorkerState }> {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController()
    const { signal } = listeners
    const deadline = setTimeout(() => {
      listeners.abort()
      reject(new UpdateTimeout())
    }, 10_000)
    const stop = () => { clearTimeout(deadline); listeners.abort() }
    const expected = new URL("/sw.js", location.href).href
    const getRegistration = async () => {
      const existing = await navigator.serviceWorker.getRegistration("/app/")
      if (existing?.scope === new URL("/app/", location.href).href &&
          existing.updateViaCache === "none" && existing.active?.scriptURL === expected) return existing
      return navigator.serviceWorker.register("/sw.js", { scope: "/app/", updateViaCache: "none" })
    }
    void getRegistration().then(registration => {
      if (signal.aborted) return
      if (!registration) throw new Error("service worker registration is unavailable")
      const watched = new Set<ServiceWorker>()
      const pending = new Set<ServiceWorker>()
      const watch = async () => {
        if (signal.aborted) return
        for (const candidate of [registration.installing, registration.waiting, registration.active]) {
          if (!candidate || watched.has(candidate)) continue
          watched.add(candidate)
          candidate.addEventListener("statechange", watch, { signal })
        }
        const worker = registration.active
        if (!worker || worker.scriptURL !== expected || pending.has(worker)) return
        // WebKit can leave the window's wrapper in "activating". The active worker answers
        // status through the same queue as adoption, after claim and window navigation finish.
        pending.add(worker)
        const state = await statusOf(worker).catch(() => undefined)
        pending.delete(worker)
        if (!signal.aborted && state && state.revision >= revision && registration.active === worker) {
          stop()
          resolve({ worker, state })
        }
      }
      registration.addEventListener("updatefound", watch, { signal })
      navigator.serviceWorker.addEventListener("controllerchange", watch, { signal })
      watch()
      void registration.update().then(watch, () => undefined)
    }).catch(error => { stop(); reject(error) })
  })
}

export const ask = (worker: ServiceWorker, message: ToWorker, ms = 60_000): Promise<FromWorker> =>
  new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => { channel.port1.close(); reject(new Error("the service worker didn't answer")) }, ms)
    channel.port1.onmessage = (event) => {
      clearTimeout(timer)
      channel.port1.close()
      resolve(event.data as FromWorker)
    }
    worker.postMessage(message, [channel.port2])
  })

export const statusOf = async (worker: ServiceWorker): Promise<WorkerState> => {
  const reply = await ask(worker, { type: "status" }, 10_000)
  if (reply.type !== "status") throw new Error("the service worker said something else")
  return reply.state
}

/** Whether `cache` holds `file` exactly as the computer's manifest says: its size and SHA-256. The
 *  app's own pages can write Cache Storage, so a kept file is checked against the manifest the
 *  computer just sent, never against what the worker keeps. */
const holds = async (cache: Cache | undefined, file: { path: string; sha256: string; size?: number }): Promise<boolean> => {
  const kept = await cache?.match(`/app/${file.path}`)
  if (!kept) return false
  const body = new Uint8Array(await kept.arrayBuffer())
  return (file.size === undefined || body.byteLength === file.size) && (await sha256Hex(body)) === file.sha256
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
  fetchBuild: (
    have: (file: { path: string; sha256: string; size?: number }) => Promise<boolean>,
    onManifest: (signed: SignedEnvelope | null) => Promise<void>,
  ) => Promise<Fetched>,
  where: { mode: "single" | "per-slot"; boundSlot: string | null },
): Promise<string> => {
  // A file is reused only when the current build's cache holds it with the hash the computer's
  // manifest gives; any other is fetched again, so a changed file can't carry into a new build.
  const old = state.current ? await caches.open(buildCache(state.current)) : undefined
  let proof: { id: string | null; signed: SignedEnvelope | null; registration: ServiceWorkerRegistration; active: ServiceWorker } | undefined
  const build = await fetchBuild(async file => {
    const kept = await holds(old, file)
    if (!proof || proof.registration.active !== proof.active) throw new BuildRefused("The worker changed.")
    return kept
  }, async signed => {
    proof = undefined
    const registration = await navigator.serviceWorker.getRegistration("/app/")
    const active = registration?.active
    if (!active || active.scriptURL !== worker.scriptURL) throw new BuildRefused("The worker is unavailable.")
    const reply = await ask(active, { type: "preflight", signed })
    if (registration.active !== active) throw new BuildRefused("The worker changed.")
    if (reply.type !== "ok" || (signed === null ? reply.id !== null : !reply.id)) {
      throw new BuildRefused("The worker refused this build.", reply.type === "refused" && reply.reason === "policy" ? "policy" : "invalid")
    }
    proof = { id: reply.id, signed, registration, active }
  })
  if (!proof) throw new BuildRefused("The client skipped the build check.")
  const manifest = readManifest(build.manifest)
  if (typeof manifest === "string") throw new BuildRefused(`The computer's build is malformed: ${manifest}.`)
  const id = proof.id ?? await buildIdOf(manifest)
  // A cache this install makes is its own to drop if the build is refused; one that was already
  // there may be a build an open tab still runs.
  const made = !(await caches.has(buildCache(id)))
  const cache = await caches.open(buildCache(id))
  try {
    for (const file of manifest.files) {
      const key = `/app/${file.path}`
      const fetched = build.files.get(file.path)
      if (fetched) {
        if ((await sha256Hex(fetched)) !== file.sha256) throw new BuildRefused(`Wrong hash for ${file.path}.`)
        await cache.put(key, new Response(fetched as Uint8Array<ArrayBuffer>))
        continue
      }
      // The same build as the current one: the file is in place, and checked just now. A file
      // fetched again above repairs that build where it is.
      if (id === state.current) continue
      const kept = await old?.match(key)
      if (!kept) throw new BuildRefused(`Missing ${file.path}.`)
      await cache.put(key, kept)
    }
  } catch (error) {
    if (made) await caches.delete(buildCache(id)).catch(() => undefined)
    throw error
  }
  const registration = await navigator.serviceWorker.getRegistration("/app/")
  const active = registration?.active
  if (!active || active.scriptURL !== worker.scriptURL) throw new BuildRefused("The worker is unavailable.")
  const reply = await ask(active, { type: "activate", id, manifest: build.manifest, ...(proof.signed && { signed: proof.signed }), ...where })
  if (registration.active !== active || reply.type !== "activated" || reply.id !== id) throw new BuildRefused("The service worker refused it.", reply.type === "refused" && reply.reason === "policy" ? "policy" : "invalid")
  return id
}
