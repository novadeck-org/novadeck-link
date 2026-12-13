// SPDX-License-Identifier: GPL-3.0-or-later
// Native checks the sender and the current main frame again on every message.
// The user agent alone is never permission to sign out.
type Handler = {
  postMessage(message: string): Promise<unknown> | void
  onmessage?: ((event: MessageEvent) => void) | null
}
type Phone = Window & { novadeck?: Handler; webkit?: { messageHandlers?: { novadeck?: Handler } } }

export const inApp = () => typeof window !== "undefined" && window === window.top &&
  /(?:^|\s)NovadeckApp\/1(?:\s|$)/.test(window.navigator.userAgent)

export const handler = () => {
  if (!inApp()) return
  const phone = window as Phone
  const target = phone.novadeck ?? phone.webkit?.messageHandlers?.novadeck
  return typeof target?.postMessage === "function" ? target : undefined
}

const send = (message: string): boolean => {
  const target = handler()
  if (!target) return false
  try {
    target.postMessage(message)?.catch(() => {})
  } catch {
    // Once routed to native, never fall back to a browser sign-out.
  }
  return true
}

export const requestPair = () => send("1 pair")
export const requestUnpair = () => send("1 unpair")

// Internal only. The guest calls this after retiring the authenticated device.
export const signedOut = (origin: string, reason: string) => {
  if (typeof window !== "undefined" && window.location.origin === origin &&
      (reason === "moved" || reason === "revoked")) send("1 signedOut " + reason)
}
