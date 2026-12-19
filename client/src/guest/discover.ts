// SPDX-License-Identifier: GPL-3.0-or-later
import { adviseClose } from "../close.ts"
import { Close } from "../constants.ts"
import { relayRoute } from "../discovery.ts"
import type { RelayRate } from "../pace.ts"
import { LinkError } from "./error.ts"

// A relay's answer is a few hundred bytes. One that goes on is cut off, not held in memory.
const short = async (response: Response): Promise<string> => {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (let size = 0; ; ) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.length
    if (size > 64 * 1024) {
      void reader.cancel().catch(() => {})
      throw new Error()
    }
    text += decoder.decode(value, { stream: true })
  }
}

export type Route = { protocol: "v1"; maxHosts: number; rate: RelayRate }
export const discover = async (origin: string, slot: string, signal?: AbortSignal,
  mode: RequestMode = "same-origin"): Promise<Route> => {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) throw new LinkError("aborted")
  signal?.addEventListener("abort", abort)
  const timeout = setTimeout(abort, 5000)
  try {
    const response = await fetch(origin + "/version", { cache: "no-store", mode, redirect: "error",
      signal: controller.signal })
    const body = JSON.parse(await short(response))
    const route = relayRoute(response.status, body)
    if (!route) throw new Error()
    if ("error" in route) throw new LinkError("update-relay")
    if (body.drained === true) throw new LinkError("ended", adviseClose(Close.drained, "drained", true))
    if (body.configured !== true || (body.layout !== "wildcard" && !(body.layout === "single" && body.slot === slot))) {
      throw new LinkError("ended", adviseClose(Close.notThisRelay, "unconfigured", true))
    }
    const { rate, burst } = body
    if (![rate, burst].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error()
    return { ...route, rate: { rate, burst } }
  } catch (error) {
    if (signal?.aborted) throw new LinkError("aborted")
    if (error instanceof LinkError) throw error
    throw new LinkError("discovery")
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener("abort", abort)
  }
}
