// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest"
import { signOut } from "../../src/page/sign-out.ts"

const { loadClient, handler } = vi.hoisted(() => ({ loadClient: vi.fn(), handler: vi.fn() }))
vi.mock("../../src/page/client-api.ts", () => ({ loadClient }))
vi.mock("../../../client/src/guest/phone.ts", () => ({ handler }))
vi.mock("../../../client/src/guest/pin-store.ts", () => ({ beforeSignOut: async () => "device" }))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each(["opening", "request"])("the authorized view gives a stalled %s one deadline and reports once", async stage => {
  const hostname = "a".repeat(26) + ".example.org"
  const origin = "https://" + hostname
  vi.stubGlobal("location", { hostname, origin, href: origin + "/?signOut" })
  vi.stubGlobal("window", {})
  vi.stubGlobal("addEventListener", vi.fn())
  const controller = new AbortController()
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal)
  vi.spyOn(performance, "now").mockReturnValue(2_000)
  const messages: string[] = []
  handler.mockReturnValue({ postMessage: async (message: string) => {
    messages.push(message)
    return message === "1 signOut" ? "1 authorized" : "1 ok"
  } })
  const waiting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const revoke = vi.fn(async () => {
    waiting.resolve()
    await release.promise
    return { told: true }
  })
  loadClient.mockResolvedValue({ openGuest: async () => {
    if (stage === "opening") {
      waiting.resolve()
      await release.promise
    }
    return { signOut: revoke }
  } })
  const result = signOut()
  await waiting.promise
  expect(deadline).toHaveBeenCalledWith(25_000)
  controller.abort()
  await result
  release.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  if (stage === "opening") expect(revoke).not.toHaveBeenCalled()
  else expect(revoke).toHaveBeenCalledWith({ signal: controller.signal })
  expect(messages).toEqual(["1 signOut", "1 unconfirmed"])
})
