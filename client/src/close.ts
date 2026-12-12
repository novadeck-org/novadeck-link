// SPDX-License-Identifier: GPL-3.0-or-later
import { Close } from "./constants.ts"

export type Advice =
  | "reconnect"
  | "backoff"
  | "retry-after"
  | "too-many-tabs"
  | "update-page"
  | "update-host"
  | "unpaired"
  | "moved"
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

/** The reason's first word, and its `key=value` words (contract 1 §1.8). */
export const parseReason = (reason: string): { word: string; params: Map<string, string> } => {
  const [word = "", ...rest] = reason.split(" ").filter((w) => w.length > 0)
  const params = new Map<string, string>()
  for (const w of rest) {
    const eq = w.indexOf("=")
    if (eq > 0) params.set(w.slice(0, eq), w.slice(eq + 1))
  }
  return { word, params }
}

/** A close reason cut to 123 bytes on a UTF-8 boundary, as WebSocket allows. */
export const cutReason = (reason: string): string => {
  const bytes = new TextEncoder().encode(reason)
  if (bytes.length <= 123) return reason
  let end = 123
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return new TextDecoder().decode(bytes.subarray(0, end))
}

/** What to do after a socket or channel closed. `opened` is false for one that never reached
 *  its relay (a browser reports those as 1006 too). `signed` is true only for the computer's own
 *  close frame, read inside the channel: a socket's close code is anyone's on the path to say (the
 *  relay's included), so only a signed 4002 means `unpaired` (security review 12-09, finding 4). */
export const adviseClose = (code: number, reason: string, opened: boolean, signed = false): Ending => {
  const { word, params } = parseReason(reason)
  const retry = params.get("retry")
  const retryAfterMs = retry !== undefined && /^\d{1,6}$/.test(retry) ? Number(retry) * 1000 : undefined
  const end = (advice: Advice): Ending =>
    retryAfterMs === undefined ? { code, reason, advice } : { code, reason, advice, retryAfterMs }
  if (!opened) return end("backoff")
  switch (code) {
    case Close.normal:
    case Close.away:
      return end("closed")
    case Close.offline:
      return end("offline")
    case Close.busy:
      return end(word === "device-limit" ? "too-many-tabs" : "backoff")
    case Close.unknownPhone:
      // Unsigned: the relay's refusal of a knock (`unknown-phone`) says only that this relay's
      // computer doesn't hold this link's key; any other is a close the next proof answers.
      if (signed) return end("unpaired")
      return end(word === "unknown-phone" ? "not-this-relay" : "reconnect")
    case Close.notThisRelay:
      return end("not-this-relay")
    case Close.replaced:
      return end("backoff")
    case Close.update:
      // `relay-limits`: the computer refused this relay's published limits (contract 1 §1.7).
      if (word === "relay-limits") return end("not-this-relay")
      return end(word === "update-host" ? "update-host" : "update-page")
    case Close.limit:
      return retryAfterMs === undefined ? { code, reason, advice: "retry-after", retryAfterMs: 5000 } : end("retry-after")
    case Close.drained:
      return end("paused")
    default:
      // 4008 lost, 1006 and every other code: lost, reconnect after a random 0.5–3 s.
      return end("reconnect")
  }
}
