// SPDX-License-Identifier: GPL-3.0-or-later
// An app build as the host's `page.manifest` describes it (design §6, "The host declares tunnel
// mode and its own policy"): each file under `/app/`, its SHA-256, its size, and the headers
// `servePage` would set for it. The service worker serves each file with those headers, and
// activates a build only once every file is there and its hash checks.
import { pagePolicy } from "./policy.ts"

export type ManifestFile = {
  /** Its path under `/app/`, with no leading slash: `index.html`, `assets/app-1a2b.js`. */
  readonly path: string
  readonly file?: string
  /** Lowercase hex SHA-256 of its bytes. */
  readonly sha256: string
  readonly size: number
  /** The headers to serve it with, as the host's `servePage` would set them. */
  readonly headers: Readonly<Record<string, string>>
}

export type Manifest = {
  /** The host's id for the build; the loader names caches by its own hash of the files. */
  readonly build?: string
  readonly files: readonly ManifestFile[]
  /** The SHA-256 of the build's `viewer-frame.html`, which the relay serves by that hash. */
  readonly viewerFrame?: string
}

/** The most a build may hold, all files together. */
export const maxBuildBytes = 256 * 1024 * 1024
const maxFiles = 4096

const hex64 = /^[0-9a-f]{64}$/

// Headers a build may set on its files; any other is left out, so a build can't use the
// service worker to say what the relay's own pages may do.
const allowedHeaders = new Set([
  "content-type",
  "content-security-policy",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
  "cache-control",
])

export const pathOk = (path: string): boolean => {
  if (path.length === 0 || path.length > 512 || path.startsWith("/")) return false
  if (/[\0\\?#]/.test(path)) return false
  return path.split("/").every((part) => part.length > 0 && !part.startsWith("."))
}

/** The manifest `value` is, or why it isn't one. */
export const readManifest = (value: unknown): Manifest | string => {
  if (typeof value !== "object" || value === null) return "not an object"
  const { build, files, viewerFrame } = value as Record<string, unknown>
  if (build !== undefined && (typeof build !== "string" || build.length > 128)) return "bad build"
  if (!Array.isArray(files) || files.length === 0 || files.length > maxFiles) return "bad files"
  if (viewerFrame !== undefined && (typeof viewerFrame !== "string" || !hex64.test(viewerFrame)))
    return "bad viewerFrame"
  const seen = new Set<string>()
  let total = 0
  const read: ManifestFile[] = []
  for (const file of files as unknown[]) {
    if (typeof file !== "object" || file === null) return "bad file"
    const { path, sha256, size, headers } = file as Record<string, unknown>
    if (typeof path !== "string" || !pathOk(path)) return `bad path ${String(path)}`
    if (seen.has(path)) return `twice: ${path}`
    seen.add(path)
    if (typeof sha256 !== "string" || !hex64.test(sha256)) return `bad sha256 for ${path}`
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return `bad size for ${path}`
    total += size
    if (typeof headers !== "object" || headers === null) return `bad headers for ${path}`
    const kept: Record<string, string> = {}
    for (const [name, text] of Object.entries(headers)) {
      if (typeof text !== "string") return `bad header ${name} for ${path}`
      if (allowedHeaders.has(name.toLowerCase())) kept[name.toLowerCase()] = text
    }
    if (!kept["content-type"]) return `no content-type for ${path}`
    read.push({ path, sha256, size, headers: kept })
  }
  if (total > maxBuildBytes) return "build too big"
  if (!seen.has("index.html")) return "no index.html"
  return {
    files: read,
    ...(typeof build === "string" ? { build } : {}),
    ...(viewerFrame === undefined ? {} : { viewerFrame }),
  }
}

const isHtml = (file: ManifestFile): boolean =>
  /^text\/html\b/i.test(file.headers["content-type"] ?? "")

/**
 * The headers a file is served with: the manifest's, and for a page its own meta policy as the
 * header when the manifest gave none, as `servePage` does. Undefined for a page with no meta
 * policy, which isn't served (and whose build doesn't activate).
 */
export const headersFor = (file: ManifestFile, body: Uint8Array): Record<string, string> | undefined => {
  const headers: Record<string, string> = { "x-content-type-options": "nosniff", ...file.headers }
  if (!isHtml(file)) return headers
  const policy = pagePolicy(new TextDecoder().decode(body))
  if (policy === undefined) return undefined
  headers["content-security-policy"] ??= policy
  return headers
}

const hexOf = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")

export const sha256Hex = async (bytes: Uint8Array): Promise<string> =>
  hexOf(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))

/** A build's id: the hash of its files' paths and hashes, so the same files are the same build. */
export const buildIdOf = async (manifest: Manifest): Promise<string> => {
  const lines = [...manifest.files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\n${file.sha256}\n${JSON.stringify(file.headers)}\n`)
  return (await sha256Hex(new TextEncoder().encode(lines.join("")))).slice(0, 32)
}

/**
 * Why a build's files can't activate, or undefined when they can: every file is there, its size
 * and hash check, and every page says its own policy.
 */
export const checkFiles = async (
  manifest: Manifest,
  bodyOf: (path: string) => Promise<Uint8Array | undefined>,
): Promise<string | undefined> => {
  for (const file of manifest.files) {
    const body = await bodyOf(file.path)
    if (body === undefined) return `missing ${file.path}`
    if (body.byteLength !== file.size) return `wrong size for ${file.path}`
    if ((await sha256Hex(body)) !== file.sha256) return `wrong hash for ${file.path}`
    if (headersFor(file, body) === undefined) return `no meta policy in ${file.path}`
  }
  return undefined
}
