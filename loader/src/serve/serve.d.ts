// SPDX-License-Identifier: GPL-3.0-or-later
// The types of `@novadeck-link/loader/serve` (dist/serve.js).

/** A response to send as is: status, every header, and the body (null for HEAD). */
export type Answer = {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array | null
}

export declare const loader: {
  /** The loader build's id, for `/version`. */
  readonly commit: string
  /** The channel versions its `/client.js` speaks: `/version`'s `channels`. */
  readonly channelVersions: readonly number[]
  /** The viewer frames it serves at `/loader/viewer-frame/<hash>.html`. */
  readonly viewerFrames: readonly string[]
  /** True when built with the test stub in place of the real client. */
  readonly stub: boolean
  /** True when built with `--bench`: `/loader/bench.html` (P3) is served. */
  readonly bench: boolean
}

/**
 * The loader's answer for a request, or null when the path isn't the loader's (the relay then
 * answers its own 404). Answers `/`, `/index.html`, `/client.js`, `/sw.js` and `/loader/*`, and
 * sends `/app/*` back to the loader. GET and HEAD; 405 for anything else on its paths.
 */
export declare function serveLoader(method: string, pathname: string): Answer | null
