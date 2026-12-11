// SPDX-License-Identifier: GPL-3.0-or-later
// The loader (design §1 and §6): the relay-served page at `/`. It reads the pairing link's
// fragment and clears it, checks the relay, registers the service worker for `/app/`, pairs this
// browser through `/client.js`, fetches the computer's build into the worker's cache, and opens
// the app at `/app/`. It's also where the app comes back to for recovery and cleanup.
import { readFragment, readLink, slotOfHost, type Pairing } from "../shared/link.ts"
import { readVersion, type RelayVersion } from "../shared/version.ts"
import type { WorkerState } from "../shared/worker-messages.ts"
import { linkErrorOf, loadClient, settle, type Ending, type Guest, type GuestModule } from "./client-api.ts"
import { element, progress, show, type Action } from "./screen.ts"
import { deleteEverything, holdsData } from "./storage.ts"
import { buildWords, cameraWords, closeDetail, rejectedWords, signInWords, storageTitle, storageWords, wordsAreFixed } from "./words.ts"
import { ask, BuildRefused, UpdateTimeout, ensureWorker, install, resumeTarget, statusOf } from "./worker.ts"

// The address the phone shows, under the intro, as the app's sign-in screen names it.
const address = document.getElementById("address")
if (address) address.textContent = location.host

type Where = {
  readonly version: RelayVersion
  readonly slot: string
  readonly mode: "single" | "per-slot"
  /** Refusals keep to the loader's own words (words.ts): on every relay but one whose policy
   *  opens any build. */
  readonly fixedWords: boolean
}

// Inside the Novadeck app, which says so in its user agent: the page is already where it should
// be, so there's no browser to send the person to and no home screen to install to.
const inApp = /(?:^|[\s;(])NovadeckApp\/1(?![\d])/.test(navigator.userAgent)

const triedKey = "nd-tried-app"
const loadedKey = "nd-loaded"

// What became of pairing on this visit, written into the address as `/?paired` or `/?unpaired`.
// It's for whatever holds this page and can see its address but nothing in it: the Novadeck app
// keeps a computer in its list on `paired`, and lets a half-added one go on `unpaired`. So
// `unpaired` is said only when it's certain this browser holds no key the computer took, and
// anything unclear (a dropped connection, a store that can't be read) says nothing: the next
// visit settles it. It changes nothing the loader does, and a reload clears it.
type Mark = "paired" | "unpaired"
const mark = (what: Mark | null): void => {
  const address = what ? `/?${what}` : "/"
  if (`${location.pathname}${location.search}` === address) return
  try {
    history.replaceState(null, "", address)
  } catch {
    // An address that can't be rewritten changes nothing here.
  }
}

// What came with this visit: read once, then cleared from the address bar.
const visit = (() => {
  const query = new URLSearchParams(location.search)
  const from = query.get("from")
  const resume = from === "adopt" ? resumeTarget(location.hash, location.origin) : undefined
  const pairing = readFragment(location.hash)
  // Whether this is the first page this tab or view has loaded here: the session's storage says
  // so, and where it can't, it isn't taken as one. That's first for this origin: a view sent on
  // from another computer's address is on a first load here too, and nothing a page can read
  // tells the two apart (the relay's pages send no referrer, and a view's history length differs
  // by who hosts it). The app holds that line: it keeps each view on its own computer's origin.
  let first = false
  try {
    first = sessionStorage.getItem(loadedKey) === null
    sessionStorage.setItem(loadedKey, "1")
  } catch {
    first = false
  }
  // The app's own Add screen has asked already, and opens its view with `?add` beside the link:
  // that one link, on that first load, in the app, isn't asked about twice. Any later navigation
  // carrying `?add` is asked, as is anything outside the app.
  const added = pairing !== undefined && query.has("add") && inApp && first
  if (location.hash || location.search) history.replaceState(null, "", "/")
  return { from, pairing, added, resume }
})()
// Used once: the waiver is the first try's, not the page's.
let addWaiver = visit.added

const again = (label = "Try again"): Action => ({ label, run: () => void start(), primary: true })
// Scanning starts over from the relay's `/version`, so a single-origin relay that now serves
// another computer is seen (and cleaned up after) before the new QR code is read.
const scanAnew: Action = { label: "Pair with a new QR code", run: () => void start({ scan: true }) }

const deviceName = (): string => {
  const agent = navigator.userAgent
  if (inApp) return `Novadeck app on ${/iPhone/.test(agent) ? "iPhone" : /iPad|Macintosh/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android" : "a phone"}`
  if (/iPhone/.test(agent)) return "iPhone"
  if (/iPad|Macintosh.*Mobile/.test(agent)) return "iPad"
  if (/Android/.test(agent)) return /Mobile/.test(agent) ? "Android phone" : "Android tablet"
  const browser = /Firefox\//.test(agent) ? "Firefox" : /Edg\//.test(agent) ? "Edge" : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "Browser"
  const system = /Windows/.test(agent) ? "Windows" : /Mac OS X/.test(agent) ? "Mac" : /Linux/.test(agent) ? "Linux" : "a computer"
  return `${browser} on ${system}`
}

const linkFor = (pairing: Pairing | undefined): string =>
  `${location.origin}/${pairing ? `#t1.${pairing.hostKey}.${pairing.code}` : ""}`

const goApp = (): void => {
  try {
    sessionStorage.setItem(triedKey, String(Date.now()))
  } catch {
    // Without it, a browser with no worker shows the relay's answer instead of the advice.
  }
  location.replace("/app/")
}

// The relay answers `/app/` only when no service worker took the request: back here with
// `?from=app` soon after sending the page there means none did.
const workerDidntTakeOver = (): boolean => {
  if (visit.from !== "app") return false
  try {
    const at = Number(sessionStorage.getItem(triedKey))
    sessionStorage.removeItem(triedKey)
    return Number.isFinite(at) && Date.now() - at < 60_000
  } catch {
    return false
  }
}

const openInBrowser = (pairing: Pairing | undefined): void => {
  // In the app there's no other browser to go to: its own view is the one that should have worked.
  if (inApp)
    return show({
      id: "app-view",
      title: "Novadeck can't open here",
      lines: ["The app's view on this phone can't keep Novadeck's pages. Update the Novadeck app and this phone's system software, then try again."],
      actions: [again()],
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
    case "offline":
      return show({ id: "computer-offline", title: "Your computer isn't connected", lines: ["Make sure Novadeck is running on it and it's awake."], actions: [retry] })
    case "unpaired":
      return unknownPhone()
    case "paused":
      return show({ id: "paused", title: "The relay is paused", lines: ["Try again in a few minutes."], actions: [retry] })
    case "update-page":
      return show({ id: "relay-update", title: "This relay needs an update", lines: ["Your computer's Novadeck is newer than this relay's page."] })
    case "update-host":
      return show({ id: "host-update", title: "Update Novadeck on your computer", lines: ["This relay's page is newer than the Novadeck on your computer."] })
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
const showEnding = (where: Where, ending: Ending | undefined, retry: Action, more: readonly Action[] = []): void => {
  showEndingScreen(ending, retry, more)
  if (ending) document.getElementById("main")?.append(element("p", { className: "detail", textContent: closeDetail(ending, where.fixedWords) }))
}

const scan = (where: Where, client: GuestModule, worker: ServiceWorker, state: WorkerState, note?: string): void => {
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
      return void pair(where, client, worker, state, read.pairing)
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

/** An action that runs once, however often its button is tapped before the screen changes. */
const once = (run: () => void): (() => void) => {
  let ran = false
  return () => {
    if (ran) return
    ran = true
    run()
  }
}

// `asked`: the person has tapped Connect for this link already (a Try again after it).
const pair = async (where: Where, client: GuestModule, worker: ServiceWorker, state: WorkerState, pairing: Pairing, asked = false): Promise<void> => {
  // Whether the person has said yes to this link, here or on the app's Add screen. A slot that
  // skipped the tap because its pin was read hasn't been asked about: if the pin is gone by a
  // Try again, that try asks.
  let confirmed = asked
  const retry: Action = { label: "Try again", primary: true, run: once(() => void pair(where, client, worker, state, pairing, confirmed)) }
  // A new try: what an earlier one on this page came to (a refused code's `unpaired`) isn't its.
  mark(null)
  let guest: Guest
  try {
    guest = await client.openGuest({ slot: where.slot, origin: location.origin, hostKey: pairing.hostKey })
  } catch (error) {
    const { kind } = linkErrorOf(error)
    if (kind === "pin-mismatch")
      return show({
        id: "wrong-computer",
        title: "This link is for a different computer",
        lines: ["This phone is already paired with another computer at this address, so the link was refused. Nothing was changed."],
      })
    // A store that can't be read isn't a slot this phone doesn't know, nor one it does: nothing is
    // sent on a guess either way.
    return storageTrouble(kind, retry)
  }
  // The tap before pairing (signed-builds design §1). A slot this phone holds no pin for is a
  // computer it has never met: nothing reaches that computer, and the code isn't spent, until the
  // person says so here. The words are the loader's, and name nothing a link or a computer said.
  // Skipped only for a slot whose pin was read, and once for the app's own Add (`visit.added`).
  const waived = addWaiver && pairing === visit.pairing
  addWaiver = false
  if (waived) confirmed = true
  if (!guest.pinned && !confirmed)
    return show({
      id: "connect",
      title: "Connect this phone to a computer?",
      lines: ["Only continue if it's your own computer.", "If someone sent you this link, close this page."],
      // One tap, one sign-in: a second tap before the screen changes would start another, with
      // the same code and a second key.
      actions: [{ label: "Connect", primary: true, run: once(() => void pair(where, client, worker, state, pairing, true)) }],
    })
  const aborter = new AbortController()
  const cancel: Action = { label: "Cancel", run: () => aborter.abort() }
  show({ id: "pairing", title: "Pairing…", busy: true, actions: [cancel] })
  const onState = (step: string): void => {
    if (step === "waiting")
      show({
        id: "waiting",
        title: "Waiting for your computer",
        busy: true,
        lines: ["It isn't connected to the relay right now. Make sure Novadeck is running on it and it's awake.", "This page keeps waiting."],
        actions: [cancel],
      })
    else if (step === "ready") show({ id: "pairing", title: "Pairing…", busy: true, actions: [cancel] })
  }
  // A key from an earlier try that was never answered for: the computer may hold it, and a
  // sign-in with a new code drops it unasked. So it's asked about first. Known, the phone is
  // paired with no code spent. Not answered for, the try goes on, but whatever comes of it can't
  // say this phone holds nothing the computer took.
  let unsettled = false
  let earlier
  try {
    earlier = await guest.device()
  } catch {
    return storageTrouble("storage", retry)
  }
  if (earlier?.state === "pending") {
    const settled = await settle(guest, { signal: aborter.signal, onState })
    if (aborter.signal.aborted) return scan(where, client, worker, state)
    if (settled.outcome === "paired") {
      mark("paired")
      void navigator.storage?.persist?.().catch(() => false)
      return refresh(where, client, guest, worker, state, true)
    }
    unsettled = settled.outcome !== "rejected"
    show({ id: "pairing", title: "Pairing…", busy: true, actions: [cancel] })
  }
  let result
  try {
    result = await guest.signIn({ code: pairing.code, name: deviceName(), signal: aborter.signal, onState })
  } catch (error) {
    const { kind, ending } = linkErrorOf(error)
    if (kind === "aborted") return scan(where, client, worker, state)
    if (kind === "pin-mismatch") return show({ id: "wrong-computer", title: "This link is for a different computer", lines: ["Nothing was changed."] })
    // The browser wouldn't keep what pairing needs. The client stops before the code is sent when
    // the computer's key can't be written, so the same link is still good.
    if (kind === "storage") return storageTrouble(kind, retry)
    // The handshake with the link's key didn't check out, or the relay refused the link's knock
    // (`not-this-relay`, `unknown-phone`: the key isn't its computer's), or the computer refused
    // it: most likely a QR code from an earlier setup of the computer. Nothing was deleted; a pin
    // is only written once a handshake succeeds.
    const refusedKnock = ending?.advice === "not-this-relay" && ending.reason.startsWith("unknown-phone")
    if (kind === "handshake" || refusedKnock || ending?.advice === "unpaired")
      return scan(where, client, worker, state, "This QR code doesn't match your computer any more. Make a new QR code on your computer.")
    return showEnding(where, ending, retry, [scanAnew])
  }
  if (!result.ok) {
    // The computer answered, and didn't take the code: this try is over, and the key made for it
    // is gone. A phone that was paired before still holds its own key, and stays paired.
    // `known-key` isn't said to be the end: the computer said it holds the key, then that it
    // doesn't. Nor is a try that began with a key the computer never answered for.
    const kept = await guest.device().catch(() => undefined)
    if (kept === null && !unsettled && result.reason !== "known-key") mark("unpaired")
    else if (kept?.state === "active") mark("paired")
    // The computer's own words only where the relay's policy opens any build; else the loader's,
    // by the reason.
    const words = result.reason === "refused" && !where.fixedWords && result.words ? result.words : signInWords(result.reason)
    return scan(where, client, worker, state, `${words} Make a new QR code on your computer.`)
  }
  mark("paired")
  // Asked once paired: browsers that grant it keep the device key through storage pressure.
  void navigator.storage?.persist?.().catch(() => false)
  return refresh(where, client, guest, worker, state, true)
}

// Whether the cached build is the bound slot's, on a single origin: the worker sends a page for
// another slot back here, so opening it would only loop.
const fits = (where: Where, state: WorkerState): boolean => where.mode !== "single" || state.boundSlot === where.slot

// Fetches the computer's current build into the worker's cache, then opens the app. With a
// build already cached and the computer away, the app opens on the cached build.
const refresh = async (where: Where, client: GuestModule, guest: Guest, worker: ServiceWorker, state: WorkerState, fresh: boolean): Promise<void> => {
  // A retry after this pairing uses the device key. The invite's code was spent at sign-in.
  if (fresh) visit.pairing = undefined
  const aborter = new AbortController()
  let away = false
  // With a build to fall back on, a computer that's away doesn't hold the app back: the app says
  // so itself, and this build is the one it runs.
  const leave = () => {
    if (fresh || !state.current || !fits(where, state)) return
    away = true
    aborter.abort()
  }
  const patience = setTimeout(leave, 8000)
  show({ id: "loading", title: "Loading Novadeck…", busy: true })
  try {
    await install(
      worker,
      state,
      (have, onManifest) =>
        guest.fetchBuild({
          onManifest,
          signal: aborter.signal,
          // The manifest is in once the files are being checked: from there on, the cached build
          // isn't waited for, as on the first file's progress. Checking a large build's kept files
          // can take longer than that patience.
          have: (file) => {
            clearTimeout(patience)
            return have(file)
          },
          onState: (step) => {
            if (step === "waiting") leave()
          },
          onProgress: (done, total) => {
            clearTimeout(patience)
            progress(`${done} of ${total} files`, total > 0 ? done / total : undefined)
          },
        }),
      { mode: where.mode, boundSlot: where.mode === "single" ? where.slot : null },
    )
  } catch (error) {
    clearTimeout(patience)
    // A worker update during the download can withdraw the previous build. Ask the
    // current worker before offering it or automatically opening it on a network failure.
    const canOpenLast = async (): Promise<boolean> => {
      if (fresh || !state.current) return false
      try {
        const registration = await navigator.serviceWorker.getRegistration("/app/")
        const active = registration?.active
        if (!active || active.scriptURL !== new URL("/sw.js", location.href).href) return false
        const current = await statusOf(active)
        return registration.active === active && current.revision >= state.revision &&
          current.current === state.current && fits(where, current)
      } catch { return false }
    }
    if (error instanceof BuildRefused) {
      const last = await canOpenLast()
      const words = where.fixedWords ? buildWords(error.code) : error.message
      return show({
        id: "build-refused",
        title: "This build can't be opened",
        lines: [words, ...(last ? ["The version you used last still works."] : [])],
        actions: [...(last ? [{ label: "Open the last version", primary: true, run: goApp }] : []), { ...again(), primary: !last }],
      })
    }
    const { kind, ending } = linkErrorOf(error)
    // Nothing here deletes the device key or the pin, which can't be made again. A relay can end a
    // connection with any code, so an ending isn't the computer's word; Try again asks the computer
    // itself. Its refusal inside the channel (hello: `unknown` or `refused`) is, and the guest drops
    // the key on that one, then says `unpaired`. The pin stays even then: a new host key always
    // comes with a new slot, so this slot's key never changes.
    if (kind === "unpaired") return start()
    if (ending?.advice === "unpaired")
      return showEnding(where, ending, again(), [scanAnew])
    // The handshake with the key this phone pinned for the slot didn't check out: a relay changed
    // a byte, or the computer couldn't read it. A computer set up again, or another one, has
    // another slot, so this is never a reason to drop the pin: nothing changes.
    if (kind === "handshake") return notChecked()
    if ((away || kind === "aborted" || kind === "network" || ["offline", "reconnect", "backoff", "paused"].includes(ending?.advice ?? "")) && await canOpenLast())
      return goApp()
    return showEnding(where, ending, again())
  }
  clearTimeout(patience)
  goApp()
}

const notChecked = (): void =>
  show({
    id: "not-checked",
    title: "Couldn't check the connection to your computer",
    lines: [
      "Nothing was opened, and nothing on this phone was changed.",
      "If it keeps happening, the relay may be faulty or changing what it passes along. You can also make a new QR code on your computer.",
    ],
    actions: [again(), scanAnew],
  })

const storageTrouble = (kind: string, retry?: Action): void =>
  show({
    id: "storage",
    title: storageTitle(inApp),
    lines: [storageWords(kind, inApp), ...(inApp ? [] : ["Open the link in a normal browser window."])],
    ...(retry ? { actions: [retry] } : {}),
  })

// Whether this phone holds a pin for `slot`: a guest opens without a link's key only then. A
// storage that can't be read counts as pinned, so it's never wiped on a guess; the guest says so.
const pinned = async (client: GuestModule, slot: string): Promise<boolean> => {
  try {
    await client.openGuest({ slot, origin: location.origin })
    return true
  } catch (error) {
    return linkErrorOf(error).kind !== "unpaired"
  }
}

// Whether it's certain this browser holds nothing for `slot`: no pin and no device key. Only a
// store that was read says so; one that can't be read, or a client that can't say, doesn't.
const holdsNothing = async (client: GuestModule, slot: string): Promise<boolean> => {
  try {
    const held = await client.stored?.({ slot, origin: location.origin })
    return held !== undefined && !held.pinned && held.device === null
  } catch {
    return false
  }
}

let started = 0
// The wait of a run that's settling a pending key: a newer run lets go of it.
let settling: AbortController | undefined

export const start = async (options: { readonly scan?: boolean } = {}): Promise<void> => {
  const run = ++started
  settling?.abort()
  settling = undefined
  // A mark from an earlier try on this page says nothing about this one.
  mark(null)
  show({ id: "checking", title: "Connecting to the relay…", busy: true })
  let version: RelayVersion | undefined
  try {
    const answer = await fetch("/version", { cache: "no-store" })
    version = answer.ok ? readVersion(await answer.json()) : undefined
  } catch {
    version = undefined
  }
  if (run !== started) return
  if (!version) {
    addEventListener("online", () => void start(), { once: true })
    return show({ id: "offline", title: "Can't reach the relay", lines: ["Check this phone's internet connection."], actions: [again()] })
  }
  if (!version.configured) return show({ id: "unconfigured", title: "This relay isn't set up yet", lines: ["Finish setting it up, then try again."], actions: [again()] })
  if (version.drained) return show({ id: "paused", title: "The relay is paused", lines: ["Try again in a few minutes."], actions: [again()] })
  const mode = version.origin
  const slot = mode === "single" ? version.boundSlot : slotOfHost(location.hostname)
  if (!slot)
    return show(
      mode === "single"
        ? { id: "no-computer", title: "No computer uses this relay yet", lines: ["Turn on “Reach this computer from anywhere” on your computer first."], actions: [again()] }
        : { id: "not-a-slot", title: "This address isn't a Novadeck computer's", lines: ["Scan the QR code on your computer again."] },
    )
  // Whose words a refusal shows (words.ts): the relay's policy says, in `/version`.
  const where: Where = { version, slot, mode, fixedWords: wordsAreFixed(version.policy?.mode) }

  if (!("serviceWorker" in navigator) || workerDidntTakeOver()) return openInBrowser(visit.pairing)
  let worker: ServiceWorker
  let state: WorkerState
  try {
    if (!version.policy) throw new UpdateTimeout()
    const ready = await ensureWorker(version.policy.revision)
    if (run !== started) return
    worker = ready.worker
    state = ready.state
  } catch (error) {
    if (run !== started) return
    if (error instanceof UpdateTimeout) return show({
      id: "worker-update", title: "Couldn't update this page",
      lines: ["Check your connection and try again."], actions: [again()],
    })
    return openInBrowser(visit.pairing)
  }

  if (visit.resume) {
    location.replace(visit.resume.href)
    return
  }

  const client = await loadClient()
  if (!client) return show({ id: "relay-update", title: "This relay needs an update", lines: ["Its page doesn't match the version this loader expects."] })
  if (!version.channelVersions.some((v) => client.channelVersions.includes(v)) && version.channelVersions.length > 0)
    return show({ id: "relay-update", title: "This relay needs an update", lines: ["Its parts don't speak the same version."] })

  // A single-origin relay serves one computer at a time, and everything on this origin belongs to
  // the one whose slot this phone pinned. A bound slot with no pin here means another computer
  // (or a new slot after "Forget every phone"): what the origin holds is the old one's, and goes.
  // Never keyed on a marker kept on the origin, which the old computer's build can rewrite; a pin
  // for the new slot needs the new computer's key, from its QR code.
  let cleared = false
  if (mode === "single" && (await holdsData(state.current)) && !(await pinned(client, slot))) {
    cleared = true
    // Said only when it takes a while: an origin left with an empty database (an earlier visit
    // that didn't pair) clears at once.
    const saying = setTimeout(() => show({ id: "clearing", title: "Clearing the old computer's data…", busy: true }), 400)
    await deleteEverything(() =>
      show({ id: "close-tabs", title: "Close other Novadeck tabs", busy: true, lines: ["This relay now serves another computer. Close Novadeck's other tabs on this phone so this one can clear the old computer's data."] }),
    )
    clearTimeout(saying)
    await ask(worker, { type: "forget" }, 10_000).catch(() => undefined)
    state = await statusOf(worker)
  }

  if (visit.pairing && !options.scan) {
    const pairing = visit.pairing
    return pair(where, client, worker, state, pairing)
  }

  let guest: Guest
  try {
    guest = await client.openGuest({ slot, origin: location.origin })
  } catch (error) {
    const { kind } = linkErrorOf(error)
    if (kind === "unpaired") {
      // Opened with no link, and nothing here to go by: no invite ever reached a computer. Not
      // when this visit just cleared the origin on the relay's word that it serves another
      // computer: then it's the relay, which isn't trusted, that says nothing is held.
      const nothing = !visit.pairing && !cleared && (await holdsNothing(client, slot))
      if (run !== started) return
      if (nothing) mark("unpaired")
      return scan(where, client, worker, state)
    }
    return storageTrouble(kind, again())
  }
  let device
  try {
    device = await guest.device()
  } catch {
    return storageTrouble("storage", again())
  }
  // A sign-in whose answer never came (a closed page, a dropped connection): the computer says
  // whether it holds this key, with no second code. Not when the person asked to pair anew.
  if (device?.state === "pending" && !options.scan) {
    // The relay holds a knock for a computer that's away, for minutes: the page says so, and
    // pairing anew is one tap away, which lets go of the wait.
    const aborter = new AbortController()
    settling = aborter
    const settled = await settle(guest, {
      signal: aborter.signal,
      onState: (step) => {
        if (step === "waiting" && run === started && !aborter.signal.aborted)
          show({
            id: "waiting",
            title: "Waiting for your computer",
            busy: true,
            lines: ["It isn't connected to the relay right now. Make sure Novadeck is running on it and it's awake.", "This page keeps waiting."],
            actions: [{ label: scanAnew.label, run: () => (aborter.abort(), void start({ scan: true })) }],
          })
      },
    })
    if (aborter.signal.aborted || run !== started) return
    switch (settled.outcome) {
      case "paired":
        device = settled.device
        break
      case "rejected": {
        // The computer's own answer: it doesn't take this key, which is dropped. `unpaired` only
        // if that leaves nothing: a key from before a pairing again is still the phone's.
        const kept = await guest.device().catch(() => undefined)
        if (kept?.state === "active") {
          device = kept
          break
        }
        if (kept === null) mark("unpaired")
        return scan(where, client, worker, state, `${rejectedWords(settled.reason)} Make a new QR code on your computer.`)
      }
      case "pending":
        // Not reached: the key is kept, and Try again, or the next visit, asks once more.
        return showEnding(where, settled.ending, again(), [scanAnew])
      case "error":
        if (settled.kind === "storage") return storageTrouble("storage", again())
        if (settled.kind === "handshake") return notChecked()
        if (settled.kind === "unpaired") {
          device = null
          break
        }
        return showEnding(where, settled.ending, again(), [scanAnew])
    }
  }
  if (device?.state === "active") mark("paired")
  if (device?.state !== "active" || options.scan) return scan(where, client, worker, state)
  return refresh(where, client, guest, worker, state, false)
}

// A new link opened on this page only changes its fragment: start again with it.
addEventListener("hashchange", () => {
  if (readFragment(location.hash)) location.reload()
})

void start()
