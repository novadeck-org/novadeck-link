// SPDX-License-Identifier: GPL-3.0-or-later
import { verifySigned } from "../../src/shared/signed.ts"
declare const self: ServiceWorkerGlobalScope

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()))
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()))
self.addEventListener("message", event => {
  const { envelope, policy, frames } = event.data
  event.waitUntil(verifySigned(envelope, policy, frames).then(
    ({ id }) => event.ports[0]?.postMessage({ id }),
    () => event.ports[0]?.postMessage({ refused: true }),
  ))
})
