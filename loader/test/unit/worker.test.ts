// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest"
import { BuildRefused, install } from "../../src/page/worker.ts"
import type { ToWorker } from "../../src/shared/worker-messages.ts"

const state = { current: null, revision: 1, policyMode: "any", boundSlot: null, mode: "per-slot" } as const
const a = { statement: "a", manifest: "one" }
const b = { statement: "b", manifest: "two" }
const worker = (allow: boolean) => ({
  scriptURL: "https://example.test/sw.js",
  postMessage: vi.fn((message: ToWorker, [port]: [MessagePort]) => {
    if (message.type !== "preflight") throw new Error("unexpected activation")
    port.postMessage(allow ? { type: "ok", id: "one" } : { type: "refused", reason: "policy" })
  }),
})

afterEach(() => vi.unstubAllGlobals())

it("asks the active worker about each host's own envelope before any files", async () => {
  const first = worker(true)
  const second = worker(false)
  const registration = { active: first }
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => registration } })
  const fetchFiles = vi.fn()
  await expect(install(first as unknown as ServiceWorker, state, async (_have, preflight) => {
    await preflight(a)
    registration.active = second
    await preflight(b)
    return fetchFiles()
  }, state)).rejects.toMatchObject({ code: "policy" })
  expect(first.postMessage.mock.calls.map(([message]) => message)).toEqual([{ type: "preflight", signed: a }])
  expect(second.postMessage.mock.calls.map(([message]) => message)).toEqual([{ type: "preflight", signed: b }])
  expect(fetchFiles).not.toHaveBeenCalled()
})

it("withdraws permission if the worker changes while looking for reusable files", async () => {
  const first = worker(true)
  const registration = { active: first }
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => registration } })
  await expect(install(first as unknown as ServiceWorker, state, async (have, preflight) => {
    await preflight(a)
    registration.active = worker(false)
    await have({ path: "index.html", sha256: "" })
    throw new Error("began downloading")
  }, state)).rejects.toBeInstanceOf(BuildRefused)
})
