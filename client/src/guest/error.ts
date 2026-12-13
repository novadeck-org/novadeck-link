// SPDX-License-Identifier: GPL-3.0-or-later
import type { Ending } from "../close.ts"

export type LinkErrorKind = "pin-mismatch" | "unpaired" | "storage" | "aborted" | "ended" | "handshake" | "bad-link" | "protocol" | "retired" | "unresolved" | "host-refused" | "discovery" | "update-relay"

export class LinkError extends Error {
  override name = "LinkError"
  readonly kind: LinkErrorKind
  /** The link names a machine this phone has seen removed. */
  declare readonly removed?: true
  readonly ending: Ending | undefined
  constructor(kind: LinkErrorKind, ending?: Ending) {
    super(ending ? `${kind}: ${ending.code} ${ending.reason}` : kind)
    this.kind = kind
    this.ending = ending
  }
}
