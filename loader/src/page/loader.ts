// SPDX-License-Identifier: GPL-3.0-or-later
// The loader (design §1 and §6): the relay-served page at `/`. It reads the pairing link's
// fragment and clears it, checks the relay, registers the service worker for `/app/`, pairs this
// browser through `/client.js`, fetches the computer's build into the worker's cache, and opens
// the app at `/app/`. It's also where the app comes back to for recovery and cleanup.
import { readLink, readFragment, slotOfHost, type Pairing } from "../shared/link.ts"
import { readVersion, type RelayVersion } from "../shared/version.ts"
import { handler, inApp as isApp, requestPair } from "../../../client/src/guest/phone.ts"
import { relayRoute } from "../../../client/src/discovery.ts"
import type { WorkerState } from "../shared/worker-messages.ts"
import { linkErrorOf, loadClient, type Ending, type Guest, type GuestModule } from "./client-api.ts"
import { holdsData } from "./storage.ts"
import { element, progress, show, type Action } from "./screen.ts"
import { cameraWords, wordsAreFixed } from "./words.ts"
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
const inApp = isApp()
const signingOut = handler() && location.href === location.origin + "/?signOut"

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
  if (!signingOut && (location.hash || location.search)) history.replaceState(null, "", "/")
  return { from, pairing, added, resume }
})()
// Used once: the waiver is the first try's, not the page's.
let addWaiver = visit.added

const relayUpdate = () => show({ id: "relay-update", title: "This relay needs an update" })
const again = (label = "Try again"): Action => ({ label, run: () => void start(), primary: true })
// Scanning starts over from the relay's `/version`, so a single-origin relay that now serves
// another computer is seen (and cleaned up after) before the new QR code is read.
const scanAnew: Action = { label: "Pair with a new QR code", run: handler() ? requestPair : () => void start({ scan: true }) }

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

const recover = (action: (ui: typeof import("./recovery.ts")) => void) => {
  const run = started
  const path = "/loader/recovery.js"
  void import(path).then(ui => {
    if (run === started) action(ui)
  }, () => {
    if (run === started) show({ id: "offline", title: "Can't reach the relay", actions: [again()] })
  })
}
const openInBrowser = (pairing?: Pairing) => recover(ui => ui.openInBrowser(pairing, inApp, again()))
const problem = (kind: string, retry: Action) =>
  kind === "storage" ? storageTrouble(kind, retry) : recover(ui => ui.retryProblem(kind, retry))
const storageTrouble = (kind: string, retry?: Action) => recover(ui => ui.storageTrouble(inApp, kind, retry))
const notChecked = () => recover(ui => ui.notChecked(again(), scanAnew))
const showEnding = (where: Where, end: Ending | undefined, retry: Action, more: Action[] = []) =>
  recover(ui => ui.showEnding(where, end, retry, more))
const showScanner = (where: Where, inApp: boolean, pair: (value: Pairing) => void, note?: string): void => {
  if (handler()) return show({ id: "scan", title: "Pair this phone", lines: note ? [note] : [] })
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

const scan = (where: Where, client: GuestModule, worker: ServiceWorker, state: WorkerState, note?: string) =>
  showScanner(where, inApp, link => void pair(where, client, worker, state, link), note)

const interrupted = async (guest: Guest, settleNow = true, scanning = false) => {
  const failed = (error?: unknown) => problem(error ? linkErrorOf(error).kind : "storage", again())
  try {
    const warning = await guest.warning()
    if (warning) {
      recover(ui => ui.uncertain(warning.acknowledge, () => void start({ scan: scanning }), failed))
      return true
    }
    const attempt = await guest.pendingAttempt()
    if (!attempt) return false
    const controller = settling = new AbortController()
    recover(ui => void ui.resolveAttempt(guest, attempt, controller, (scan, denied) => {
      if (scan || settleNow) visit.pairing = undefined
      void start({ scan, denied })
    }, failed, settleNow))
    return true
  } catch (error) { failed(error); return true }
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
    if (kind === "update-relay") return relayUpdate()
    if (kind === "bad-link") return scan(where, client, worker, state, "This pairing link is invalid. Make a new QR code on your computer.")
    if (kind === "pin-mismatch") return recover(ui => void ui.wrongPin(client, where.slot, retry,
      error => problem(linkErrorOf(error).kind, retry), linkErrorOf(error).removed))
    if (kind === "unresolved") return problem(kind, retry)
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
  if (await interrupted(guest)) return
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
  let result
  try {
    result = await guest.signIn({ code: pairing.code, name: deviceName(), signal: aborter.signal, onState })
  } catch (error) {
    const { kind, ending } = linkErrorOf(error)
    if (kind === "update-relay") return relayUpdate()
    if (kind === "aborted") return scan(where, client, worker, state)
    if (kind === "pin-mismatch") return show({ id: "wrong-computer", title: "This link is for a different computer", lines: ["Nothing was changed."] })
    // The browser wouldn't keep what pairing needs. The client stops before the code is sent when
    // the computer's key can't be written, so the same link is still good.
    if (kind === "storage") return storageTrouble(kind, retry)
    if (await interrupted(guest, false)) return
    if (["discovery", "protocol", "host-refused", "unresolved"].includes(kind)) return problem(kind, retry)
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
    if (kept === null && result.reason !== "known-key") mark("unpaired")
    else if (kept?.state === "active") mark("paired")
    // The computer's own words only where the relay's policy opens any build; else the loader's,
    // by the reason.
    return recover(ui => ui.denied(where, result, note => scan(where, client, worker, state, note)))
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
  let waiting = 0
  const leave = () => {
    if (fresh || !state.current || !fits(where, state)) return
    away = true
    aborter.abort()
  }
  const patience = setTimeout(leave, 8000)
  const loading = () => show({ id: "loading", title: "Loading Novadeck…", busy: true })
  loading()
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
            const token = ++waiting
            if (step === "waiting") {
              leave()
              if (!away) recover(ui => void ui.waitForHost(guest, () => waiting === token))
            } else if (step === "ready") loading()
          },
          onProgress: (done, total) => {
            clearTimeout(patience)
            progress(`${done} of ${total} files`, total > 0 ? done / total : undefined)
          },
        }),
      { mode: where.mode, boundSlot: where.mode === "single" ? where.slot : null },
    )
  } catch (error) {
    ++waiting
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
      return recover(ui => ui.buildRefused(where, error, last, again(), goApp))
    }
    const { kind, ending } = linkErrorOf(error)
    // Only the guest can forget a device after an authenticated refusal.
    // Relay closes and local host refusals cannot clear a pool's keys.
    if (kind === "storage") return storageTrouble(kind, again())
    if (kind === "update-relay") return relayUpdate()
    // Keep the address stable while the native view handles the terminal report.
    if (kind === "unpaired") return handler() ? scan(where, client, worker, state) : start()
    if (ending?.advice === "unpaired" || ending?.advice === "moved")
      return showEnding(where, ending, again(), [scanAnew])
    // The handshake with the key this phone pinned for the slot didn't check out: a relay changed
    // a byte, or the computer couldn't read it. A computer set up again, or another one, has
    // another slot, so this is never a reason to drop the pin: nothing changes.
    if (kind === "handshake") return notChecked()
    if ((away || kind === "aborted" || kind === "network" || kind === "discovery" || ["offline", "reconnect", "backoff", "paused"].includes(ending?.advice ?? "")) && await canOpenLast())
      return goApp()
    if (["pin-mismatch", "host-refused", "unresolved", "protocol", "discovery"].includes(kind)) return problem(kind, again())
    if (ending?.advice === "offline") return recover(ui => void ui.offline(guest, again(), where, ending))
    return showEnding(where, ending, again())
  }
  ++waiting
  clearTimeout(patience)
  goApp()
}

// Whether it's certain this browser holds nothing for `slot`: no pin and no device key. Only a
// store that was read says so; one that can't be read, or a client that can't say, doesn't.
const holdsNothing = async (client: GuestModule, slot: string): Promise<boolean> => {
  try {
    const held = await client.stored({ slot, origin: location.origin })
    return held !== undefined && !held.pinned && held.device === null
  } catch {
    return false
  }
}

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

let started = 0
// The wait of a run that's settling a pending key: a newer run lets go of it.
let settling: AbortController | undefined

export const start = async (options: { readonly scan?: boolean; denied?: string } = {}): Promise<void> => {
  const run = ++started
  settling?.abort()
  settling = undefined
  // A mark from an earlier try on this page says nothing about this one.
  mark(null)
  show({ id: "checking", title: "Connecting to the relay…", busy: true })
  let version: RelayVersion | undefined
  try {
    const answer = await fetch("/version", { cache: "no-store", mode: "same-origin", redirect: "error" })
    const facts = await answer.json()
    const route = relayRoute(answer.status, facts)
    if (route && "error" in route && run === started) return relayUpdate()
    version = route ? readVersion(facts) : undefined
  } catch {
    version = undefined
  }
  if (run !== started) return
  if (!version) {
    addEventListener("online", () => void start(), { once: true })
    return show({ id: "offline", title: "Couldn’t verify this relay’s settings", lines: ["Check the relay address and this phone’s internet connection."], actions: [again()] })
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
  if (mode === "single" && await holdsData(state.current) && !await pinned(client, slot)) {
    const path = "/loader/rebind.js"
    try {
      const module: typeof import("./rebind.ts") = await import(path)
      await module.rebind()
      cleared = true
    } catch { return storageTrouble("storage", again()) }
  }
  if (cleared) {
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
    if (kind === "update-relay") return relayUpdate()
    if (kind === "unpaired") {
      // Opened with no link, and nothing here to go by: no invite ever reached a computer. Not
      // when this visit just cleared the origin on the relay's word that it serves another
      // computer: then it's the relay, which isn't trusted, that says nothing is held.
      const nothing = !visit.pairing && !cleared && (await holdsNothing(client, slot))
      if (run !== started) return
      if (nothing) mark("unpaired")
      return scan(where, client, worker, state)
    }
    return kind === "unresolved" ? problem(kind, again()) : storageTrouble(kind, again())
  }
  if (await interrupted(guest, true, !!options.scan)) return
  let device
  try {
    device = await guest.device()
  } catch (error) {
    return problem(linkErrorOf(error).kind, again())
  }
  if (!device && options.denied) {
    mark("unpaired")
    return scan(where, client, worker, state, options.denied)
  }
  if (device?.state === "active" && !options.scan) mark("paired")
  if (device?.state !== "active" || options.scan) return scan(where, client, worker, state)
  return refresh(where, client, guest, worker, state, false)
}

// A new link opened on this page only changes its fragment: start again with it.
addEventListener("hashchange", () => {
  if (readFragment(location.hash)) location.reload()
})

if (signingOut) {
  show({ id: "sign-out", title: "Signing out…", busy: true })
  const path = "/loader/sign-out.js"
  void import(path).then(module => module.signOut()).catch(() => {
    show({ id: "sign-out-failed", title: "Couldn’t confirm sign-out", actions: [{ label: "Back to Novadeck", href: "/" }] })
  })
} else void start()
