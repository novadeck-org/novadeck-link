// SPDX-License-Identifier: GPL-3.0-or-later
// What the relay serves of the loader (design §6, "Paths on the slot's origin"): one function
// with no I/O, the same in the Node and Cloudflare builds. The build inlines every file with the
// headers it's served with; the relay routes every GET or HEAD that isn't `/version` or `/r1/*`
// here, and answers its own 404 for a null.
// @ts-expect-error: the build provides it.
import { assets, meta } from "virtual:loader-assets"

export type Answer = {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array | null
}

type Asset = { readonly headers: Record<string, string>; readonly base64: string }

export const loader: {
  readonly commit: string
  readonly channelVersions: readonly number[]
  readonly viewerFrames: readonly string[]
  readonly stub: boolean
  readonly bench: boolean
} = meta

const decoded = new Map<string, Uint8Array>()
const bytesOf = (path: string, asset: Asset): Uint8Array => {
  let bytes = decoded.get(path)
  if (!bytes) {
    const text = atob(asset.base64)
    bytes = new Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
    decoded.set(path, bytes)
  }
  return bytes
}

const plain = (status: number, text: string, extra: Record<string, string> = {}): Answer => ({
  status,
  headers: {
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...extra,
  },
  body: new TextEncoder().encode(text),
})

export function serveLoader(method: string, pathname: string): Answer | null {
  const path = pathname === "/index.html" ? "/" : pathname
  const app = path === "/app" || path.startsWith("/app/")
  const asset = (assets as Record<string, Asset>)[path]
  if (!asset && !app) return null
  if (method !== "GET" && method !== "HEAD") return plain(405, "Not allowed.", { allow: "GET, HEAD" })
  // `/app/` reaches the relay only when no service worker took it: the loader says what to do.
  if (app) return { status: 302, headers: { location: "/?from=app", "cache-control": "no-store", "referrer-policy": "no-referrer" }, body: null }
  const body = bytesOf(path, asset!)
  return {
    status: 200,
    headers: { ...asset!.headers, "content-length": String(body.byteLength) },
    body: method === "HEAD" ? null : body,
  }
}
