// SPDX-License-Identifier: GPL-3.0-or-later
// The loader's own words for a refusal, chosen by a bounded reason code (signed-builds design §1).
// On a relay that opens only release builds, nothing a computer or a relay sent is shown as it
// came, and no raw error text either: a code picks one of the sentences in this file, and anything
// it doesn't know gets the plain one. This is the one file those sentences live in.

/** Whether this relay's refusals keep to the loader's words. Only a relay whose policy says it
 *  opens any build (`any`) shows a computer's own words; a relay that doesn't say is taken as one
 *  that opens release builds only. */
export const wordsAreFixed = (policyMode: unknown): boolean => policyMode !== "any"

const pick = <K extends string>(words: Readonly<Record<K, string>>, code: unknown, otherwise: NoInfer<K>): string =>
  words[typeof code === "string" && Object.hasOwn(words, code) ? (code as K) : otherwise]

/** A sign-in the computer didn't take (`signIn`'s reasons). */
export const signInWords = (reason: unknown): string =>
  pick(
    {
      code: "This pairing code was already used or has expired.",
      "known-key": "This pairing code was already used or has expired.",
      "bad-proof": "Your computer couldn't check this phone's key.",
      refused: "Your computer didn't accept this phone.",
    },
    reason,
    "refused",
  )

/** A pending key the computer doesn't hold (`settle`'s `rejected` reasons). */
export const rejectedWords = (reason: unknown): string =>
  pick(
    {
      unknown: "This phone's pairing didn't finish.",
      refused: "Your computer signed this phone out.",
      "bad-proof": "Your computer couldn't check this phone's key.",
    },
    reason,
    "unknown",
  )

/** A build that can't be opened (`BuildRefused`'s code). */
export const buildWords = (code: unknown): string =>
  pick(
    {
      policy: "This computer runs a Novadeck version this relay doesn't serve. Update Novadeck on it, then try again.",
      invalid: "What your computer sent didn't check out, so nothing was opened. Try again, and update Novadeck on it if it keeps happening.",
    },
    code,
    "invalid",
  )

/** A camera that didn't start (the error's name, as `getUserMedia` gives it). */
export const cameraWords = (name: unknown): string =>
  pick(
    {
      NotAllowedError: "The camera isn't allowed for this page. Allow it, or paste the pairing link instead.",
      NotFoundError: "This phone has no camera this page can use. Paste the pairing link instead.",
      NotReadableError: "Something else is using the camera. Close it, or paste the pairing link instead.",
      other: "The camera didn't start. Paste the pairing link instead.",
    },
    name,
    "other",
  )

/** What the storage screen is called: in the Novadeck app there's no browser to speak of. */
export const storageTitle = (inApp: boolean): string => (inApp ? "Novadeck can't keep its data on this phone right now" : "This browser won't keep Novadeck")

/** Why Novadeck's data can't be kept here (a `LinkError`'s kind). In the app there's no private
 *  window and no other browser to try: what's left is the phone's own storage. */
export const storageWords = (kind: unknown, inApp = false): string =>
  inApp
    ? pick(
        {
          storage: "The phone's storage may be full. Free up some space, then try again.",
          other: "Something went wrong reading what Novadeck keeps on this phone.",
        },
        kind,
        "other",
      )
    : pick(
        {
          storage: "Its storage is off, as in a private window, or full.",
          other: "Something went wrong reading what this browser keeps.",
        },
        kind,
        "other",
      )

// The close reasons the relay and the channel library use (PROTOCOL.md, contract 1 §1.8 and
// contract 2): the first word of a reason is shown in the small print only when it's one of these.
const closeWords: ReadonlySet<string> = new Set([
  "aborted",
  "ack",
  "backlog",
  "binary",
  "busy",
  "denied",
  "device-limit",
  "drained",
  "early",
  "error",
  "evicted",
  "full",
  "handshake",
  "heartbeat",
  "knock",
  "lost",
  "no-progress",
  "not-this-relay",
  "off",
  "offline",
  "origin",
  "pairs",
  "proof",
  "protocol",
  "rate",
  "rebound",
  "refused",
  "relay-limits",
  "replaced",
  "revoked",
  "secret",
  "signed-out",
  "size",
  "superseded",
  "text",
  "timeout",
  "unconfigured",
  "unknown-phone",
  "update",
  "update-host",
  "update-page",
  "ws",
])

/** The small print under an ending: the close code, and the reason's first word when it's a known
 *  one. With `fixed` off, the reason as it came. */
export const closeDetail = (ending: { readonly code: number; readonly reason: string }, fixed: boolean): string => {
  const code = Number.isInteger(ending.code) ? String(ending.code) : ""
  const said = typeof ending.reason === "string" ? ending.reason : ""
  const first = said.split(" ").find((each) => each.length > 0) ?? ""
  const reason = fixed ? (closeWords.has(first) ? first : "") : said
  return [code, reason].filter((each) => each.length > 0).join(" ")
}
