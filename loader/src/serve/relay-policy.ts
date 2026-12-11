// SPDX-License-Identifier: GPL-3.0-or-later
import type { RelayPolicy } from "../shared/signed.ts"

export type PolicyStatus = {
  readonly format: 1
  readonly revision: number
  readonly digest: string
  readonly mode: RelayPolicy["mode"]
  readonly keys: readonly string[]
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const hex = /^[0-9a-f]{64}$/
const unique = (values: readonly string[]): boolean => new Set(values).size === values.length

/** Invalid or absent configuration is fail closed, including an unsupported future format. */
export const readRelayPolicy = async (raw: unknown): Promise<{ policy: RelayPolicy; status: PolicyStatus } | null> => {
  if (typeof raw !== "string") return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!record(value) || value.format !== 1 || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 ||
        typeof value.floor !== "string" || !version.test(value.floor) || !Array.isArray(value.keys) || !Array.isArray(value.revoked)) return null
    if (!value.revoked.every(id => typeof id === "string" && hex.test(id)) || !unique(value.revoked)) return null
    const ids: string[] = []
    for (const key of value.keys) {
      if (!record(key) || typeof key.id !== "string" || key.id.length === 0 || !record(key.jwk)) return null
      const jwk = key.jwk
      if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) || !/^[A-Za-z0-9_-]{43}$/.test(jwk.y) || "d" in jwk) return null
      await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
      ids.push(key.id)
    }
    if (!unique(ids)) return null
    if (value.mode !== "any" && value.mode !== "release" &&
        !(Array.isArray(value.mode) && value.mode.every(id => typeof id === "string" && ids.includes(id)) && unique(value.mode))) return null
    const policy: RelayPolicy = {
      format: 1,
      revision: value.revision as number,
      mode: value.mode as RelayPolicy["mode"],
      keys: value.keys.map(key => ({ id: key.id, jwk: { kty: "EC", crv: "P-256", x: key.jwk.x, y: key.jwk.y } })),
      floor: value.floor,
      revoked: value.revoked,
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)))
    const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("")
    return { policy, status: { format: 1, revision: policy.revision, digest, mode: policy.mode, keys: ids } }
  } catch {
    return null
  }
}
