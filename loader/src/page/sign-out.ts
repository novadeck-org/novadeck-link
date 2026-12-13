// SPDX-License-Identifier: GPL-3.0-or-later
// Loaded only for the native confirmation view. The URL is not permission.
// Android replies on the object, iOS through the returned promise.
import { beforeSignOut } from "../../../client/src/guest/pin-store.ts"
import { handler } from "../../../client/src/guest/phone.ts"
import { relayRoute } from "../../../client/src/discovery.ts"
import { readVersion } from "../shared/version.ts"
import { slotOfHost, slotShape } from "../shared/link.ts"
import { loadClient } from "./client-api.ts"

async function slotForView() {
  const slot = slotOfHost(location.hostname)
  if (slot) return slot
  const response = await fetch("/version", { cache: "no-store", mode: "same-origin", redirect: "error" })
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
  let result = "1 unconfirmed"
  try {
    const slot = await slotForView()
    const client = slot && here() && await loadClient()
    if (slot && client && here()) {
      const state = await beforeSignOut(slot)
      if (state === "empty") result = "1 empty"
      else if (here()) {
        const guest = await client.openGuest({ slot, origin: location.origin })
        if (here() && (await guest.signOut()).told === true && state === "device") result = "1 told"
      }
    }
  } catch {
    // Even storage and protocol failures must leave the native warning in place.
  }
  if (here()) await target.postMessage(result)
}
