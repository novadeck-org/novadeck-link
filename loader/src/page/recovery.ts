// SPDX-License-Identifier: GPL-3.0-or-later
// Loaded only when a connection needs recovery or the phone needs a scanner.
import { readLink, type Pairing } from "../shared/link.ts"
import type { Ending, Guest, PendingAttempt, SignInResult } from "./client-api.ts"
import { element, show, type Action } from "./screen.ts"
import { buildWords, cameraWords, closeDetail, rejectedWords, signInWords, storageTitle, storageWords } from "./words.ts"

type Where = { fixedWords: boolean }
const linkFor = (pairing: Pairing | undefined): string =>
  `${location.origin}/${pairing ? `#t1.${pairing.hostKey}.${pairing.code}` : ""}`

export const openInBrowser = (pairing: Pairing | undefined, inApp: boolean, retry: Action): void => {
  // In the app there's no other browser to go to: its own view is the one that should have worked.
  if (inApp)
    return show({
      id: "app-view",
      title: "Novadeck can't open here",
      lines: ["The app's view on this phone can't keep Novadeck's pages. Update the Novadeck app and this phone's system software, then try again."],
      actions: [retry],
    })
  const link = linkFor(pairing)
  const actions: Action[] = []
  if (/Android/.test(navigator.userAgent)) {
    const url = new URL(link)
    actions.push({
      label: "Open in Chrome",
      href: `intent://${url.host}${url.pathname}${url.hash}#Intent;scheme=https;package=com.android.chrome;end`,
      primary: true,
    })
  }
  const box = element("input", { className: "link" })
  box.readOnly = true
  box.value = link
  actions.push({
    label: "Copy link",
    run: () => {
      box.select()
      void navigator.clipboard?.writeText(link).catch(() => document.execCommand("copy"))
    },
    primary: actions.length === 0,
  })
  show({
    id: "open-in-browser",
    title: "Open this in your browser",
    lines: [
      "This app's built-in browser can't keep Novadeck on this phone.",
      "Open the link in Chrome, Safari or another browser instead.",
    ],
    extra: box,
    actions,
  })
}

const showEndingScreen = (ending: Ending | undefined, retry: Action, more: readonly Action[]): void => {
  // The computer (signed, inside the channel) or the relay (refusing the knock) doesn't know this
  // phone. Neither deletes anything here, and a new QR code is the way on.
  const unknownPhone = (): void =>
    show({
      id: "unknown-phone",
      title: "Your computer doesn't know this phone",
      lines: ["Make a new QR code on your computer and scan it. Nothing was deleted on this phone."],
      actions: [retry, ...more],
    })
  switch (ending?.advice) {
    case "moved":
      return show({ id: "moved", title: "This computer is now part of your Novadeck.", lines: ["Pair this phone again from any of your machines."], actions: more })
    case "offline":
      return show({ id: "computer-offline", title: "Your computer isn't connected", lines: ["Make sure Novadeck is running on it and it's awake."], actions: [retry] })
    case "unpaired":
      return unknownPhone()
    case "paused":
      return show({ id: "paused", title: "The relay is paused", lines: ["Try again in a few minutes."], actions: [retry] })
    case "update-page":
      return show({ id: "relay-update", title: "This relay needs an update", lines: ["Your computer's Novadeck is newer than this relay's page."] })
    case "update-host":
      return show({ id: "host-update", title: "Update Novadeck on this computer", lines: ["This relay's page is newer than the Novadeck on your computer."] })
    case "too-many-tabs":
      return show({ id: "too-many-tabs", title: "Too many Novadeck tabs are open on this phone", lines: ["Close one, then try again."], actions: [retry] })
    case "not-this-relay":
      // The relay refused this link's knock (`4002 unknown-phone`): its computer doesn't hold this
      // key. That's the relay's word, not the computer's, so it isn't `unpaired` (client #29).
      if (ending.reason.startsWith("unknown-phone")) return unknownPhone()
      return ending.reason.startsWith("unconfigured")
        ? show({ id: "unconfigured", title: "This relay isn't set up yet", lines: ["Finish setting it up, then try again."], actions: [retry] })
        : show({ id: "not-this-relay", title: "This relay doesn't serve your computer", lines: ["Make a new QR code on your computer."], actions: [retry, ...more] })
    case "retry-after": {
      const asked = Math.ceil((ending.retryAfterMs ?? 10_000) / 1000)
      const seconds = Number.isFinite(asked) ? Math.min(3600, Math.max(1, asked)) : 10
      return show({ id: "limit", title: "Too much at once", lines: [`Try again in ${seconds} s.`], actions: [retry] })
    }
    default:
      return show({ id: "lost", title: "The connection dropped", lines: ["Check this phone's internet connection."], actions: [retry] })
  }
}

// The words, then the close code and reason in small print: on a phone, with no console, it's what
// a person can read back to whoever helps them.
export const showEnding = (where: Where, ending: Ending | undefined, retry: Action, more: readonly Action[] = []): void => {
  showEndingScreen(ending, retry, more)
  if (ending) document.getElementById("main")?.append(element("p", { className: "detail", textContent: closeDetail(ending, where.fixedWords) }))
}

export const scan = (where: Where, inApp: boolean, pair: (value: Pairing) => void, note?: string): void => {
  const pasted = element("textarea", { className: "paste" })
  pasted.placeholder = "Paste the pairing link here"
  pasted.rows = 3
  pasted.hidden = true
  const camera = element("div", { className: "camera" })
  const message = element("p", { className: "note" })
  let scanning: AbortController | undefined
  const use = (text: string) => {
    const read = readLink(text, location.origin)
    if (read.kind === "pairing") {
      scanning?.abort()
      return void pair(read.pairing)
    }
    message.textContent =
      read.kind === "elsewhere"
        ? `That link is for ${read.origin}. Open it there instead.`
        : "That isn't a pairing link. It starts with https:// and has #t1. in it."
  }
  pasted.addEventListener("input", () => pasted.value.includes("#t1.") && use(pasted.value))
  const extra = element("div", { className: "extra" }, [camera, pasted, message])
  show({
    id: "scan",
    title: "Pair this phone",
    lines: [
      ...(note ? [note] : []),
      "On your computer, choose “Pair a phone” and scan its QR code with this phone's camera.",
      ...(inApp ? [] : ["In an app from the home screen, scan or paste the link here instead."]),
    ],
    extra,
    actions: [
      {
        label: "Scan a QR code",
        primary: true,
        run: () => {
          scanning?.abort()
          scanning = new AbortController()
          message.textContent = ""
          const path = "/loader/qr.js"
          import(path)
            .then((qr: { scan: (into: HTMLElement, signal: AbortSignal) => Promise<string> }) => qr.scan(camera, scanning!.signal))
            .then(use, (error: unknown) => {
              if (scanning?.signal.aborted) return
              message.textContent = where.fixedWords
                ? cameraWords(error instanceof Error ? error.name : undefined)
                : `The camera didn't start: ${String(error instanceof Error ? error.message : error)}`
            })
        },
      },
      {
        label: "Paste a pairing link",
        run: () => {
          pasted.hidden = false
          pasted.focus()
        },
      },
    ],
  })
}

export const notChecked = (retry: Action, scanAnew: Action): void =>
  show({
    id: "not-checked",
    title: "Couldn't check the connection to your computer",
    lines: [
      "Nothing was opened, and nothing on this phone was changed.",
      "If it keeps happening, the relay may be faulty or changing what it passes along. You can also make a new QR code on your computer.",
    ],
    actions: [retry, scanAnew],
  })

export const storageTrouble = (inApp: boolean, kind: string, retry?: Action): void =>
  show({
    id: "storage",
    title: storageTitle(inApp),
    lines: [storageWords(kind, inApp), ...(inApp ? [] : ["Open the link in a normal browser window."])],
    ...(retry ? { actions: [retry] } : {}),
  })

const warning = "The earlier pairing may have succeeded. Resetting here won’t revoke it. Sign this phone out from a machine you trust."

export const confirmReset = (attempt: PendingAttempt, retry: Action, reload: (scan: boolean) => void, failed: () => void) => {
  let resetting = false
  show({
    id: "confirm-reset", title: "Reset this pairing attempt?", lines: [warning],
    actions: [
      { ...retry, label: "Keep trying" },
      { label: "Reset this attempt", run() {
        if (resetting) return
        resetting = true
        void attempt.abandon().then(result => reload(result === "unconfirmed"), failed)
      } },
    ],
  })
}

export const uncertain = (acknowledge: () => Promise<boolean>, reload: () => void, failed: () => void) =>
  show({ id: "unconfirmed", title: "Check your paired phones", lines: [warning],
    actions: [{ label: "I understand", primary: true, run: () => void acknowledge().then(reload, failed) }] })

export const resolveAttempt = async (
  guest: Guest,
  attempt: PendingAttempt,
  controller: AbortController,
  restart: (scan: boolean, denied?: string) => void,
  fail: () => void,
  settleNow: boolean,
) => {
  const { signal } = controller
  let stopped = false
  const retry = { label: "Try again", primary: true, run: () => { stopped = true; restart(false) } }
  const reset = { label: "Pair again", run: () => {
    stopped = true
    controller.abort()
    confirmReset(attempt, retry, restart, fail)
  } }
  const actions = [retry, reset]
  const waiting = () => show({ id: "waiting", title: "Checking the earlier pairing", busy: true,
    lines: ["If the computer is offline, you can wait or pair again."], actions })
  if (signal.aborted) return
  const uncertain = () => show({ id: "pending", title: "The earlier pairing couldn’t be confirmed", actions })
  if (!settleNow) return uncertain()
  waiting()
  const result = await guest.settle({ signal })
  if (stopped || signal.aborted) return
  if (result.outcome === "error" && result.kind === "storage") return fail()
  if (result.outcome === "error" && result.kind === "unpaired") return restart(false, rejectedWords("refused"))
  if (result.outcome === "pending" || result.outcome === "error") {
    return uncertain()
  }
  restart(false, result.outcome === "rejected" ? rejectedWords(result.reason) + " Make a new QR code on your computer." : undefined)
}

export const denied = (where: Where, inApp: boolean, result: Extract<SignInResult, { ok: false }>, pair: (value: Pairing) => void) => {
  const words = result.reason === "refused" && !where.fixedWords && result.words ? result.words : signInWords(result.reason)
  scan(where, inApp, pair, words + " Make a new QR code on your computer.")
}

export const buildRefused = (where: Where, error: import("./worker.ts").BuildRefused, last: boolean, retry: Action, open: () => void) => {
  const words = where.fixedWords ? buildWords(error.code) : error.message
  show({
    id: "build-refused",
    title: "This build can't be opened",
    lines: [words, ...(last ? ["The version you used last still works."] : [])],
    actions: [...(last ? [{ label: "Open the last version", primary: true, run: open }] : []), { ...retry, primary: !last }],
  })
}
