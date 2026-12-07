// SPDX-License-Identifier: GPL-3.0-or-later
// What the loader page and the service worker say to each other, over a MessageChannel port.

export type WorkerState = {
  readonly mode: "single" | "per-slot" | null
  readonly boundSlot: string | null
  /** The build new pages get, or none yet. */
  readonly current: string | null
}

export type ToWorker =
  | { readonly type: "status" }
  /** The loader has put the build's files in `nd-build-<id>`: check them and make it current. */
  | {
      readonly type: "activate"
      readonly id: string
      readonly manifest: unknown
      readonly mode: "single" | "per-slot"
      readonly boundSlot: string | null
    }
  /** The loader deleted this origin's storage: drop what's held in memory. */
  | { readonly type: "forget" }

export type FromWorker =
  | { readonly type: "status"; readonly state: WorkerState }
  | { readonly type: "activated"; readonly id: string }
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "forgotten" }
