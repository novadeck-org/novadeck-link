// SPDX-License-Identifier: GPL-3.0-or-later
// Loaded only for the native confirmation view. The URL is not permission.
// Android replies on the object, iOS through the returned promise.
import { beforeSignOut } from "../../../client/src/guest/pin-store.ts"
import { handler } from "../../../client/src/guest/phone.ts"
import { relayRoute } from "../../../client/src/discovery.ts"
import { readVersion } from "../shared/version.ts"
import { slotOfHost, slotShape } from "../shared/link.ts"
import { loadClient } from "./client-api.ts"

async function slotForView(signal: AbortSignal) {
  const slot = slotOfHost(location.hostname)
  if (slot) return slot
  const response = await fetch("/version", { signal, cache: "no-store", mode: "same-origin", redirect: "error" })
  const facts = await response.json()
  const route = relayRoute(response.status, facts)
  const version = readVersion(facts)
  if (route && "protocol" in route && version?.origin === "single" && version.boundSlot &&
      slotShape.test(version.boundSlot)) return version.boundSlot
}

export async function signOut(): Promise<void> {
  const target = handler()
  let live = true
  addEventListener("pagehide", () => { live = false }, { once: true })
  const here = () => live && location.href === location.origin + "/?signOut" && !!handler()
  if (!target || !here()) throw new Error("Missing view")
  const android = "novadeck" in window
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const answer = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => resolve(null), 3000)
      if (android) target.onmessage = event => resolve(event.data)
      target.postMessage("1 signOut")?.then(resolve, reject)
    })
    if (answer !== "1 authorized" || !here()) throw new Error("Not authorized")
  } finally {
    clearTimeout(timer)
    if (android) target.onmessage = null
  }
  // Native closes the view 30 seconds after showing it, which is about when
  // this page started loading. Count from there and reserve time for the
  // reply, even when an import or a storage operation cannot be cancelled.
  const signal = AbortSignal.timeout(Math.max(0, 27_000 - performance.now()))
  const timeout = new Promise<string>(resolve => {
    signal.addEventListener("abort", () => resolve("1 unconfirmed"), { once: true })
  })
  const result = await Promise.race([
    retire(signal, () => !signal.aborted && here()).catch(() => "1 unconfirmed"),
    timeout,
  ])
  if (here()) await target.postMessage(result)
}

async function retire(signal: AbortSignal, current: () => boolean) {
  const slot = await slotForView(signal)
  if (!slot || !current()) return "1 unconfirmed"
  const client = await loadClient()
  if (!client || !current()) return "1 unconfirmed"
  const state = await beforeSignOut(slot)
  if (!current()) return "1 unconfirmed"
  if (state === "empty") return "1 empty"
  const guest = await client.openGuest({ slot, origin: location.origin })
  if (!current()) return "1 unconfirmed"
  const { told } = await guest.signOut({ signal })
  return told === true && state === "device" ? "1 told" : "1 unconfirmed"
}
