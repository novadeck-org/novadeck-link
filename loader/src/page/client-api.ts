// SPDX-License-Identifier: GPL-3.0-or-later
// What the loader uses of `/client.js`, the channel library's guest role
// (`client/API.md`, version 1). This is the one file that knows its shape.

import type { SignedEnvelope } from "../shared/signed.ts"

export type Advice =
  | "reconnect"
  | "backoff"
  | "retry-after"
  | "too-many-tabs"
  | "update-page"
  | "update-host"
  | "unpaired"
  | "offline"
  | "paused"
  | "not-this-relay"
  | "closed"

export type Ending = {
  readonly code: number
  readonly reason: string
  readonly advice: Advice
  readonly retryAfterMs?: number
}

/** A `LinkError`'s kinds the loader meets. */
export type LinkErrorKind = "aborted" | "ended" | "pin-mismatch" | "unpaired" | "storage" | "network" | (string & {})

export type Device = {
  readonly id: string
  readonly state: "active" | "pending"
  readonly name: string
  readonly createdAt: number
}

export type PrepareState = "connecting" | "waiting" | "ready"

export type SignInResult =
  | { readonly ok: true; readonly device: Device }
  | { readonly ok: false; readonly reason: "code" }
  | { readonly ok: false; readonly reason: "known-key" }
  | { readonly ok: false; readonly reason: "bad-proof" }
  | { readonly ok: false; readonly reason: "refused"; readonly words: string }

/** How a pending device stands with its computer (`settle()`, client/API.md). */
export type Settled =
  | { readonly outcome: "paired"; readonly device: Device }
  | { readonly outcome: "rejected"; readonly reason: "unknown" | "refused" | "bad-proof" }
  | { readonly outcome: "pending"; readonly ending: Ending }
  | { readonly outcome: "error"; readonly kind: LinkErrorKind; readonly ending?: Ending }

export type ClientManifestFile = {
  readonly path: string
  readonly size: number
  readonly sha256: string
  readonly headers: Readonly<Record<string, string>>
}

export type Build = {
  readonly manifest: { readonly files: readonly ClientManifestFile[] } & Record<string, unknown>
  readonly files: ReadonlyMap<string, Uint8Array>
}

export type Guest = {
  readonly slot: string
  readonly origin: string
  readonly pinned: boolean
  device(): Promise<Device | null>
  signIn(options: {
    readonly code: string
    readonly name: string
    readonly signal?: AbortSignal
    readonly onState?: (state: PrepareState) => void
  }): Promise<SignInResult>
  /** An older `/client.js` (met only while a relay's files change over) answered with the device,
   *  or null for everything else: read it through `settle()` below. */
  settle(options?: { readonly signal?: AbortSignal; readonly onState?: (state: PrepareState) => void }): Promise<Settled | Device | null>
  fetchBuild(options?: {
    readonly onManifest?: (signed: SignedEnvelope | null) => Promise<void>
    readonly signal?: AbortSignal
    readonly have?: (file: ClientManifestFile) => boolean | Promise<boolean>
    /** Asked of the client (not in API.md draft 1): the prepare states, as `signIn` gives them. */
    readonly onState?: (state: PrepareState) => void
    readonly onProgress?: (done: number, total: number) => void
  }): Promise<Build>
  forget(): Promise<void>
}

/** What this browser holds for a slot and its origin (`stored()`, client/API.md). */
export type Stored = { readonly pinned: boolean; readonly device: Device | null }

export type GuestModule = {
  readonly apiVersion: number
  readonly channelVersions: readonly number[]
  /** What's stored for a slot, read without a guest. Throws `storage` for a store it can't read.
   *  An addition to version 1: an older `/client.js` has none. */
  stored?(options: { readonly slot: string; readonly origin?: string }): Promise<Stored>
  /** Deletes the client's own IndexedDB, for the rebind cleanup. */
  deleteStorage?(): Promise<void>
  openGuest(options: { readonly slot: string; readonly origin?: string; readonly hostKey?: string }): Promise<Guest>
}

/** The API versions of `/client.js` this loader knows. */
export const knownApiVersions: readonly number[] = [1]

/** The client's own IndexedDB, deleted with the rest on a rebind. */
export const clientDatabases: readonly string[] = ["novadeck-link"]

/** A `LinkError`'s kind and ending, read by shape so a second copy of the class still reads. */
export const linkErrorOf = (error: unknown): { kind: LinkErrorKind; ending?: Ending } => {
  if (error && typeof error === "object" && typeof (error as { kind?: unknown }).kind === "string") {
    const { kind, ending } = error as { kind: string; ending?: Ending }
    return ending ? { kind, ending } : { kind }
  }
  if (error instanceof DOMException && error.name === "AbortError") return { kind: "aborted" }
  return { kind: "network" }
}

/** A pending device settled, in the client's four outcomes. Whatever isn't one of the first three
 *  is `error`: a throw, or an older client's null, which never said which it was. */
export const settle = async (guest: Guest, options?: { readonly signal?: AbortSignal; readonly onState?: (state: PrepareState) => void }): Promise<Settled> => {
  try {
    const answer = await guest.settle(options)
    if (answer === null) return { outcome: "error", kind: "unknown" }
    return "outcome" in answer ? answer : { outcome: "paired", device: answer }
  } catch (error) {
    return { outcome: "error", ...linkErrorOf(error) }
  }
}

/** Loads `/client.js`, or none when it can't be used: the relay then needs an update. */
export const loadClient = async (): Promise<GuestModule | undefined> => {
  try {
    const path = "/client.js"
    const module = (await import(path)) as Partial<GuestModule>
    if (typeof module.apiVersion !== "number" || !knownApiVersions.includes(module.apiVersion)) return undefined
    if (typeof module.openGuest !== "function") return undefined
    return module as GuestModule
  } catch {
    return undefined
  }
}
