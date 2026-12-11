// SPDX-License-Identifier: GPL-3.0-or-later
// Only a manifest verified under this worker's complete policy can authorise cached bytes.
// Cache Storage is writable by pages. It holds envelopes, never trusted verification results.
import { buildIdOf, checkFiles, headersFor, readManifest, sha256Hex, type Manifest } from "../shared/manifest.ts"
import { verifySigned, type RelayPolicy, type SignedEnvelope } from "../shared/signed.ts"
import { slotOfHost } from "../shared/link.ts"
import { boundSlotOf } from "../shared/version.ts"
import type { ToWorker, FromWorker } from "../shared/worker-messages.ts"

declare const self: ServiceWorkerGlobalScope
declare const __OFFLINE_HTML__: string
declare const __OFFLINE_POLICY__: string
declare const __RELAY_POLICY__: RelayPolicy
declare const __VIEWER_FRAMES__: readonly string[]

const policy = __RELAY_POLICY__
const stateCache = "nd-loader-state"
const stateKey = "/__nd/state"
const updateInterval = 5 * 60_000
export const buildCache = (id: string): string => `nd-build-${id}`

type BuildRecord = {
  // Classification under the last policy that verified the envelope, never proof of a signature.
  readonly signed: boolean
  readonly envelope?: SignedEnvelope
  readonly manifest?: unknown
}
type Kept = {
  readonly format: 2
  readonly mode: "single" | "per-slot" | null
  readonly boundSlot: string | null
  readonly current: string | null
  readonly builds: Readonly<Record<string, BuildRecord>>
  // Retain withdrawn selections until their clients close. They must never use a newer build.
  readonly clients: Readonly<Record<string, string>>
}
const fresh = (): Kept => ({ format: 2, mode: null, boundSlot: null, current: null, builds: {}, clients: {} })
const idOk = (id: unknown): id is string => typeof id === "string" && /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(id)
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const refusal = (reason: "invalid" | "policy"): FromWorker => ({ type: "refused", reason })
const invalid = (): never => { throw new Error("invalid") }

let memo: Kept | undefined
const trusted = new Map<string, Manifest>()
// An adoption bridge can resume only the build selected for that window by this worker.
const resumes = new Map<string, string>()
let operations: Promise<unknown> = Promise.resolve()
// Fetches and mutations share one queue so activation, tab selections and saves stay consistent.
const serial = <T>(run: () => Promise<T>): Promise<T> => {
  const result = operations.then(run)
  operations = result.catch(() => undefined)
  return result
}

const verify = async (record: BuildRecord): Promise<{ id: string; manifest: Manifest; signed: boolean }> => {
  if (!object(record) || typeof record.signed !== "boolean") return invalid()
  if (record.envelope !== undefined) {
    return verifySigned(record.envelope, policy, __VIEWER_FRAMES__)
  }
  if (policy.mode !== "any") throw new Error("policy")
  const manifest = readManifest(record.manifest)
  if (typeof manifest === "string") return invalid()
  if (manifest.viewerFrame !== undefined && !__VIEWER_FRAMES__.includes(manifest.viewerFrame)) throw new Error("policy")
  const id = await buildIdOf(manifest)
  if (policy.revoked.includes(id)) throw new Error("policy")
  return { id, manifest, signed: false }
}

const save = async (state: Kept): Promise<void> => {
  const cache = await caches.open(stateCache)
  await cache.put(stateKey, new Response(JSON.stringify(state), { headers: { "content-type": "application/json" } }))
  memo = state
}

const sweep = async (builds: Kept["builds"], candidates: readonly string[], preserve?: string): Promise<void> => {
  // Unrecorded caches can belong to another tab whose download is still in progress.
  for (const id of candidates) {
    if (id !== preserve && idOk(id) && !Object.hasOwn(builds, id)) await caches.delete(buildCache(id))
  }
  for (const id of trusted.keys()) if (!Object.hasOwn(builds, id)) trusted.delete(id)
}

const readState = async (): Promise<Response | undefined> => (await caches.open(stateCache)).match(stateKey)

const load = async (again = false, preserve?: string): Promise<Kept> => {
  if (memo && !again) return memo
  // On WebKit a replacement worker can miss the saved state on its first lookup even
  // though reopening the cache immediately finds the previous worker's client selections.
  const kept = await readState() ?? await readState()
  let state = fresh()
  let candidates: string[] = []
  if (kept) {
    try {
      const value: unknown = await kept.json()
      if (object(value) && object(value.builds)) candidates = Object.keys(value.builds)
      if (object(value) && value.format === 2 && object(value.builds) && object(value.clients) &&
          (value.mode === null || value.mode === "single" || value.mode === "per-slot") &&
          (value.boundSlot === null || typeof value.boundSlot === "string")) {
        const builds: Record<string, BuildRecord> = {}
        for (const [id, record] of Object.entries(value.builds)) {
          try {
            if (!idOk(id)) continue
            const result = await verify(record as BuildRecord)
            if (result.id !== id) continue
            builds[id] = { ...record as BuildRecord, signed: result.signed }
            trusted.set(id, result.manifest)
          } catch {
            // A withdrawn or changed envelope cannot authorise its cache, even on a cold start.
          }
        }
        const clients = Object.fromEntries(Object.entries(value.clients).filter(([id, build]) => id.length > 0 && idOk(build))) as Record<string, string>
        state = { format: 2, mode: value.mode, boundSlot: value.boundSlot,
          current: idOk(value.current) && Object.hasOwn(builds, value.current) ? value.current : null, builds, clients }
      }
    } catch {
      // An unreadable or format-1 state is dropped. IndexedDB device keys and pins stay intact.
    }
  }
  if (kept) await save(state)
  else memo = state // A miss must not overwrite an existing selection with an empty state.
  await sweep(state.builds, candidates, preserve)
  return state
}

const prune = async (state: Kept): Promise<Kept> => {
  const open = new Set((await self.clients.matchAll({ type: "all", includeUncontrolled: true })).map(client => client.id))
  const clients = Object.fromEntries(Object.entries(state.clients).filter(([id]) => open.has(id)))
  const used = new Set([...Object.values(clients), ...(state.current ? [state.current] : [])])
  return { ...state, clients, builds: Object.fromEntries(Object.entries(state.builds).filter(([id]) => used.has(id))) }
}

const redirect = (to: string): Response => Response.redirect(new URL(to, self.location.origin).href, 302)
const plain = (status: number, text: string): Response => new Response(text, {
  status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" },
})
const offline = (): Response => new Response(__OFFLINE_HTML__, {
  status: 503, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": __OFFLINE_POLICY__,
    "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" },
})

const adoptWindows = async (state: Kept): Promise<void> => {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  await Promise.all(windows.map(async client => {
    const url = new URL(client.url)
    if (url.origin !== self.location.origin || !url.pathname.startsWith("/app/")) return
    const id = state.clients[client.id]
    const target = new URL("/?from=policy", self.location.origin)
    if (id && Object.hasOwn(state.builds, id)) {
      const token = crypto.randomUUID()
      resumes.set(token, id)
      target.search = "?from=adopt"
      target.hash = new URLSearchParams({ token, path: url.pathname + url.search + url.hash }).toString()
    }
    try {
      // The loader is outside this scope. It waits for activation before using the resume token.
      const navigation = client.navigate(target.href)
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5_000) })
      const landed = await Promise.race([navigation, deadline]).finally(() => clearTimeout(timer))
      if (landed && landed.url === target.href) return
    } catch {
      // A failed navigation leaves the already-loaded document in the stated residual window.
    }
    try { client.postMessage({ type: "reload", reason: "policy" }) } catch {
      // Closed windows cannot receive the fallback message either.
    }
  }))
}

let lastUpdate: number | undefined
let updating: Promise<void> | undefined
const update = (): Promise<void> => {
  if (updating) return updating
  updating = (async () => {
    const now = performance.now()
    // Only this worker global owns the throttle. Its first activity always checks the script.
    if (lastUpdate !== undefined && now >= lastUpdate && now - lastUpdate < updateInterval) return
    lastUpdate = now
    await self.registration.update()
  })().catch(() => undefined).finally(() => { updating = undefined })
  return updating
}

const boundSlotNow = async (): Promise<string | null | undefined> => {
  try {
    const answer = await fetch("/version", { cache: "no-store", signal: AbortSignal.timeout(8000) })
    return answer.ok ? boundSlotOf(await answer.json()) : undefined
  } catch { return undefined }
}

const changed = async (id: string): Promise<void> => {
  const state = await load()
  const builds = { ...state.builds }
  delete builds[id]
  await save({ ...state, builds, current: state.current === id ? null : state.current })
  trusted.delete(id)
  await caches.delete(buildCache(id))
}

const serve = async (state: Kept, id: string, path: string, head: boolean): Promise<Response | "changed"> => {
  const manifest = trusted.get(id)
  if (!manifest || !Object.hasOwn(state.builds, id)) return "changed"
  const file = manifest.files.find(file => file.path === path)
  if (!file) return plain(404, "Not in this build.")
  const kept = await (await caches.open(buildCache(id))).match(`/app/${path}`)
  if (!kept) { await changed(id); return "changed" }
  const body = new Uint8Array(await kept.arrayBuffer())
  if (body.byteLength !== file.size || await sha256Hex(body) !== file.sha256) { await changed(id); return "changed" }
  const headers = headersFor(file, body)
  if (!headers) { await changed(id); return "changed" }
  // Adding this to every MIME type also covers every worker-script MIME the browser accepts.
  const origin = self.location.origin
  const socket = new URL(origin)
  socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:"
  const narrow = `connect-src ${origin} ${socket.origin}; form-action 'none'; frame-ancestors 'none'`
  headers["content-security-policy"] = [headers["content-security-policy"], narrow].filter(Boolean).join(", ")
  return new Response(head ? null : body as Uint8Array<ArrayBuffer>, { status: 200, headers })
}

const pathOf = (url: URL): string | undefined => {
  try {
    const path = decodeURIComponent(url.pathname.slice("/app/".length))
    return path === "" || path.endsWith("/") ? `${path}index.html` : path
  } catch { return undefined }
}
const navigate = async (event: FetchEvent, url: URL): Promise<Response> => {
  let state = await load(true)
  if (state.mode === "single" || slotOfHost(self.location.hostname) === undefined) {
    const bound = await boundSlotNow()
    if (bound === undefined) return offline()
    if (bound !== state.boundSlot) return redirect("/?from=rebind")
  }
  const token = url.searchParams.get("__nd_resume")
  const id = token === null ? state.current : resumes.get(token)
  if (token !== null) resumes.delete(token)
  if (!id || !Object.hasOwn(state.builds, id)) return redirect("/?from=nobuild")
  const asked = pathOf(url)
  const manifest = trusted.get(id)!
  const path = asked && /\.html$/.test(asked) && manifest.files.some(file => file.path === asked) ? asked : "index.html"
  if (event.resultingClientId) {
    state = { ...state, clients: { ...state.clients, [event.resultingClientId]: id } }
    await save(state)
  }
  const served = await serve(state, id, path, event.request.method === "HEAD")
  return served === "changed" ? redirect("/?from=nobuild") : served
}
const subresource = async (event: FetchEvent, url: URL): Promise<Response> => {
  let state = await load()
  const id = state.clients[event.clientId]
  if (!id || !Object.hasOwn(state.builds, id)) return plain(403, "This build is no longer available.")
  if (event.resultingClientId && !Object.hasOwn(state.clients, event.resultingClientId)) {
    state = { ...state, clients: { ...state.clients, [event.resultingClientId]: id } }
    await save(state)
  }
  const path = pathOf(url)
  if (path === undefined) return plain(404, "Not in this build.")
  const served = await serve(state, id, path, event.request.method === "HEAD")
  return served === "changed" ? plain(500, "This build changed after it was checked.") : served
}

const activate = async (message: Extract<ToWorker, { type: "activate" }>): Promise<FromWorker> => {
  if (!idOk(message.id) || (message.mode !== "single" && message.mode !== "per-slot") ||
      (message.boundSlot !== null && typeof message.boundSlot !== "string")) return refusal("invalid")
  const state = await load(false, message.id)
  const record: BuildRecord = message.signed === undefined ? { signed: false, manifest: message.manifest } :
    { signed: false, envelope: message.signed }
  const result = await verify(record)
  if (result.id !== message.id) return refusal("invalid")
  const cache = await caches.open(buildCache(message.id))
  const reason = await checkFiles(result.manifest, async path => {
    const kept = await cache.match(`/app/${path}`)
    return kept ? new Uint8Array(await kept.arrayBuffer()) : undefined
  })
  if (reason !== undefined) {
    if (!Object.hasOwn(state.builds, message.id)) await caches.delete(buildCache(message.id))
    return refusal("invalid")
  }
  trusted.set(message.id, result.manifest)
  const kept = await prune({ ...state, mode: message.mode, boundSlot: message.boundSlot, current: message.id,
    builds: { ...state.builds, [message.id]: record.envelope === undefined ? { signed: false, manifest: result.manifest } : { ...record, signed: result.signed } } })
  await save(kept)
  await sweep(kept.builds, Object.keys(state.builds))
  return { type: "activated", id: message.id }
}
const answer = async (message: ToWorker): Promise<FromWorker> => {
  switch (message.type) {
    case "status": {
      const { mode, boundSlot, current } = await load(true)
      return { type: "status", state: { mode, boundSlot, current, revision: policy.revision, policyMode: policy.mode } }
    }
    case "preflight": {
      if (message.signed === null) return policy.mode === "any" ? { type: "ok", id: null } : refusal("policy")
      const { id } = await verifySigned(message.signed, policy, __VIEWER_FRAMES__)
      return { type: "ok", id }
    }
    case "activate": return activate(message)
    case "forget":
      memo = undefined
      trusted.clear()
      resumes.clear()
      return { type: "forgotten" }
    default: return refusal("invalid")
  }
}

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()))
self.addEventListener("activate", event => event.waitUntil(serial(async () => {
  const state = await load(true)
  await self.clients.claim()
  await adoptWindows(state)
})))
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url)
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/app/")) return
  event.waitUntil(update())
  if (event.request.method !== "GET" && event.request.method !== "HEAD") {
    event.respondWith(plain(405, "Not here."))
    return
  }
  event.respondWith(serial(() => event.request.mode === "navigate" ? navigate(event, url) : subresource(event, url)))
})
self.addEventListener("message", event => {
  const port = event.ports[0]
  if (!port || event.origin !== self.location.origin) return
  event.waitUntil(update())
  event.waitUntil(serial(() => answer(event.data as ToWorker)).then(
    reply => port.postMessage(reply),
    (error: unknown) => port.postMessage(refusal(error instanceof Error && error.message === "policy" ? "policy" : "invalid")),
  ))
})
