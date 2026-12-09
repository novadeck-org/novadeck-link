// SPDX-License-Identifier: GPL-3.0-or-later
// The service worker (design §6): served at `/sw.js` and registered for `/app/` only, so the
// loader at `/` stays reachable whatever an app build does. It serves the app's files from Cache
// Storage, each with the headers the host's manifest gives it, and switches to a new build only
// once the loader has fetched every file and each hash checks. Each file's hash is checked again
// as it's served, since the app's own pages can write Cache Storage. A tab keeps the build it
// opened with until it closes.
//
// In single-origin mode it reads the relay's bound slot from `/version` on each navigation: a
// changed slot sends the page to the loader for cleanup, and an unreachable `/version` gets the
// offline screen, since a rebind may have finished meanwhile (design §1).
import { buildIdOf, checkFiles, headersFor, readManifest, sha256Hex, type Manifest, type ManifestFile } from "../shared/manifest.ts"
import { slotOfHost } from "../shared/link.ts"
import { boundSlotOf } from "../shared/version.ts"
import type { ToWorker, FromWorker, WorkerState } from "../shared/worker-messages.ts"

declare const self: ServiceWorkerGlobalScope
// Filled in by the build: the offline screen, self-contained, and its policy.
declare const __OFFLINE_HTML__: string
declare const __OFFLINE_POLICY__: string

const stateCache = "nd-loader-state"
const stateKey = "/__nd/state"
export const buildCache = (id: string): string => `nd-build-${id}`

type Kept = WorkerState & {
  readonly format: 1
  readonly builds: Readonly<Record<string, Manifest>>
  /** The build each open page runs, by its client id. */
  readonly clients: Readonly<Record<string, string>>
}

const fresh = (): Kept => ({ format: 1, mode: null, boundSlot: null, current: null, builds: {}, clients: {} })

let memo: Kept | undefined
const files = new Map<string, Map<string, ManifestFile>>()

const load = async (again = false): Promise<Kept> => {
  if (memo && !again) return memo
  const cache = await caches.open(stateCache)
  const kept = await cache.match(stateKey)
  let state = fresh()
  if (kept) {
    try {
      const value = (await kept.json()) as Kept
      if (value.format === 1) state = value
    } catch {
      // A state it can't read is no state: the loader fetches a build again.
    }
  }
  memo = state
  return state
}

const save = async (state: Kept): Promise<void> => {
  memo = state
  const cache = await caches.open(stateCache)
  await cache.put(stateKey, new Response(JSON.stringify(state), { headers: { "content-type": "application/json" } }))
}

// A build's id is the hash of its manifest, so a kept manifest that no longer gives its id was
// changed after activation (the app's pages can write Cache Storage): "changed", and none of its
// files is served.
const filesOf = async (state: Kept, id: string): Promise<Map<string, ManifestFile> | undefined | "changed"> => {
  const known = files.get(id)
  if (known) return known
  const manifest = state.builds[id]
  if (!manifest) return undefined
  if ((await buildIdOf(manifest)) !== id) return "changed"
  const byPath = new Map(manifest.files.map((file) => [file.path, file]))
  files.set(id, byPath)
  return byPath
}

const fileIn = async (state: Kept, id: string, path: string): Promise<ManifestFile | undefined> => {
  const byPath = await filesOf(state, id)
  return byPath === "changed" ? undefined : byPath?.get(path)
}

// Drops builds no open page runs and that aren't current, and pages that have closed.
// What the state keeps once no live page needs a build, and a sweep that deletes the rest. The
// state is saved before the sweep, so a failed save never leaves the current build without files.
const prune = async (state: Kept): Promise<{ kept: Kept; sweep: () => Promise<void> }> => {
  const open = new Set((await self.clients.matchAll({ type: "all", includeUncontrolled: true })).map((c) => c.id))
  const clients = Object.fromEntries(Object.entries(state.clients).filter(([id]) => open.has(id)))
  const used = new Set([...Object.values(clients), ...(state.current ? [state.current] : [])])
  const builds = Object.fromEntries(Object.entries(state.builds).filter(([id]) => used.has(id)))
  const sweep = async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("nd-build-") && !used.has(name.slice("nd-build-".length))) await caches.delete(name)
    }
    for (const id of files.keys()) if (!used.has(id)) files.delete(id)
  }
  return { kept: { ...state, clients, builds }, sweep }
}

const redirect = (to: string): Response => Response.redirect(new URL(to, self.location.origin).href, 302)

const offline = (): Response =>
  new Response(__OFFLINE_HTML__, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": __OFFLINE_POLICY__,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  })

const plain = (status: number, text: string): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } })

// The relay's bound slot now, or undefined when `/version` can't be read.
const boundSlotNow = async (): Promise<string | null | undefined> => {
  try {
    const answer = await fetch("/version", { cache: "no-store", signal: AbortSignal.timeout(8000) })
    if (!answer.ok) return undefined
    return boundSlotOf(await answer.json())
  } catch {
    return undefined
  }
}

// A build whose kept files or manifest changed after activation, or lost a file, is never served
// from again. A changed file's entry goes, and a current build stops being current, so the loader
// fetches the computer's files again rather than offer this build as the last that worked.
const changed = async (id: string, path?: string): Promise<void> => {
  if (path !== undefined) await (await caches.open(buildCache(id))).delete(`/app/${path}`)
  const state = await load(true)
  if (state.current === id) await save({ ...state, current: null })
}

/** The file's response, or "changed" when the kept build isn't the one that was checked. */
const serve = async (state: Kept, id: string, path: string, head: boolean): Promise<Response | "changed"> => {
  const byPath = await filesOf(state, id)
  if (byPath === "changed") {
    await changed(id)
    return "changed"
  }
  const file = byPath?.get(path)
  if (!file) return plain(404, "Not in this build.")
  const kept = await (await caches.open(buildCache(id))).match(`/app/${path}`)
  if (!kept) {
    await changed(id)
    return "changed"
  }
  const body = new Uint8Array(await kept.arrayBuffer())
  if (body.byteLength !== file.size || (await sha256Hex(body)) !== file.sha256) {
    await changed(id, path)
    return "changed"
  }
  const headers = headersFor(file, body)
  if (!headers) return plain(500, "This page says no policy, so it isn't served.")
  return new Response(head ? null : (body as Uint8Array<ArrayBuffer>), { status: 200, headers })
}

const pathOf = (url: URL): string | undefined => {
  try {
    const path = decodeURIComponent(url.pathname.slice("/app/".length))
    return path === "" || path.endsWith("/") ? `${path}index.html` : path
  } catch {
    return undefined
  }
}

const navigate = async (event: FetchEvent, url: URL): Promise<Response> => {
  let state = await load(true)
  // Single-origin by the kept state, or by the address itself: a slot's own origin is named for it.
  // The kept state is writable by the app's pages, so it alone can't turn the check off.
  if (state.mode === "single" || slotOfHost(self.location.hostname) === undefined) {
    const bound = await boundSlotNow()
    if (bound === undefined) return offline()
    if (bound !== state.boundSlot) return redirect("/?from=rebind")
  }
  const id = state.current
  if (!id || !state.builds[id]) return redirect("/?from=nobuild")
  const asked = pathOf(url)
  // A path the build doesn't hold is the app's own route: its page answers it.
  const path = asked && (await fileIn(state, id, asked)) && /\.html$/.test(asked) ? asked : "index.html"
  if (event.resultingClientId) {
    state = { ...state, clients: { ...state.clients, [event.resultingClientId]: id } }
    await save(state)
  }
  const served = await serve(state, id, path, event.request.method === "HEAD")
  return served === "changed" ? redirect("/?from=nobuild") : served
}

const subresource = async (event: FetchEvent, url: URL): Promise<Response> => {
  let state = await load()
  let id = state.clients[event.clientId] ?? state.current
  if (!id || !state.builds[id]) {
    state = await load(true)
    id = state.clients[event.clientId] ?? state.current
  }
  if (!id || !state.builds[id]) return plain(404, "No build.")
  // A worker the page starts runs the page's build too.
  if (event.resultingClientId && !state.clients[event.resultingClientId]) {
    state = { ...state, clients: { ...state.clients, [event.resultingClientId]: id } }
    await save(state)
  }
  const path = pathOf(url)
  if (path === undefined) return plain(404, "Not in this build.")
  const served = await serve(state, id, path, event.request.method === "HEAD")
  return served === "changed" ? plain(500, "This build changed after it was checked.") : served
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/app/")) return
  const method = event.request.method
  if (method !== "GET" && method !== "HEAD") {
    event.respondWith(plain(405, "Not here."))
    return
  }
  event.respondWith(event.request.mode === "navigate" ? navigate(event, url) : subresource(event, url))
})

// A build the loader has put in `nd-build-<id>`: checked file by file, then made current.
const activate = async (message: Extract<ToWorker, { type: "activate" }>): Promise<FromWorker> => {
  const manifest = readManifest(message.manifest)
  if (typeof manifest === "string") return { type: "refused", reason: manifest }
  const cache = await caches.open(buildCache(message.id))
  const reason = await checkFiles(manifest, async (path) => {
    const kept = await cache.match(`/app/${path}`)
    return kept ? new Uint8Array(await kept.arrayBuffer()) : undefined
  })
  let state = await load(true)
  if (reason !== undefined) {
    if (state.current !== message.id && !Object.values(state.clients).includes(message.id))
      await caches.delete(buildCache(message.id))
    return { type: "refused", reason }
  }
  state = {
    ...state,
    mode: message.mode,
    boundSlot: message.boundSlot,
    current: message.id,
    builds: { ...state.builds, [message.id]: manifest },
  }
  const { kept, sweep } = await prune(state)
  await save(kept)
  await sweep()
  return { type: "activated", id: message.id }
}

const answer = async (message: ToWorker): Promise<FromWorker> => {
  switch (message.type) {
    case "status": {
      const { mode, boundSlot, current } = await load(true)
      return { type: "status", state: { mode, boundSlot, current } }
    }
    case "activate":
      return activate(message)
    case "forget":
      memo = undefined
      files.clear()
      return { type: "forgotten" }
  }
}

self.addEventListener("message", (event) => {
  const port = event.ports[0]
  if (!port || event.origin !== self.location.origin) return
  event.waitUntil(
    answer(event.data as ToWorker).then(
      (reply) => port.postMessage(reply),
      (error: unknown) => port.postMessage({ type: "refused", reason: String(error) } satisfies FromWorker),
    ),
  )
})
