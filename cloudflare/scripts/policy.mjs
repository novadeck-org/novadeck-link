// SPDX-License-Identifier: AGPL-3.0-or-later
// Main's policy and deploy checks also govern an older code artifact.
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readRelayPolicy } from "../../loader/src/serve/relay-policy.ts"

const hex = /^[0-9a-f]{64}$/
const sha = /^[0-9a-f]{7,40}$/
export const digestOf = bytes => createHash("sha256").update(bytes).digest("hex")

export async function readPolicy(bytes) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const parsed = JSON.parse(raw)
  if (parsed?.format !== 1) throw new Error(`main's deploy tools do not support policy format ${String(parsed?.format)}`)
  const result = await readRelayPolicy(raw)
  if (!result) throw new Error("invalid relay policy")
  return result.policy
}

export function checkPolicy(policy, digest, capability, live) {
  if (!Number.isSafeInteger(capability) || capability < policy.format) throw new Error("artifact cannot enforce the policy format")
  if (live?.relay !== "novadeck-link" || typeof live.commit !== "string" || !sha.test(live.commit)) throw new Error("unreadable live relay version")
  // The last pre-policy relay has no policy field. Null is a new relay missing its configuration.
  if (!Object.hasOwn(live, "policy")) return
  const previous = live.policy
  if (!previous || !Number.isSafeInteger(previous.revision) || previous.revision < 1 ||
      typeof previous.digest !== "string" || !hex.test(previous.digest)) throw new Error("unreadable live relay policy")
  if (previous.revision > policy.revision) throw new Error("live policy revision is newer")
  if (previous.revision === policy.revision && previous.digest !== digest) throw new Error("changed policy at the live revision")
}

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
export async function prepare({ root, output, versionUrl = "https://aaaaaaaaaaaaaaaaaaaaaaaaaa.novadeck.link/version", override = "", fetchVersion }) {
  const bytes = execFileSync("git", ["-C", root, "show", "origin/main:policy/relay.json"], { stdio: ["ignore", "pipe", "pipe"] })
  const shape = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
  const digest = digestOf(bytes)
  let capability
  try { capability = JSON.parse(await readFile(resolve(root, "loader/dist/policy-format.json"), "utf8")) } catch { capability = null }
  // The format guard always applies, including while the live relay is unavailable.
  if (!Number.isSafeInteger(capability) || capability < shape?.format || !Number.isSafeInteger(shape?.format) || shape.format < 1) throw new Error("artifact cannot enforce the policy format")
  const policy = await readPolicy(bytes)
  let live
  let overridden = false
  try {
    live = await (fetchVersion ?? (async () => {
      const response = await fetch(versionUrl, { signal: AbortSignal.timeout(10_000), cache: "no-store" })
      if (!response.ok) throw new Error(`live /version returned ${response.status}`)
      return response.json()
    }))()
    if (live?.relay !== "novadeck-link" || typeof live.commit !== "string" || !sha.test(live.commit) ||
        Object.hasOwn(live, "policy") && (!live.policy || !Number.isSafeInteger(live.policy.revision) || live.policy.revision < 1 ||
          typeof live.policy.digest !== "string" || !hex.test(live.policy.digest))) throw new Error("unreadable live relay version or policy")
  } catch (error) {
    if (!override.trim()) throw new Error(`cannot read live /version: ${error.message}; an explicit outage override is required`)
    overridden = true
    live = undefined
  }
  if (live) checkPolicy(policy, digest, capability, live)
  const commit = git(root, "rev-parse", "HEAD").trim()
  let policyOnly = false
  if (live?.policy && live.policy.digest !== digest) {
    try {
      const previous = git(root, "rev-parse", "--verify", `${live.commit}^{commit}`).trim()
      git(root, "merge-base", "--is-ancestor", previous, "origin/main")
      git(root, "diff", "--quiet", previous, commit, "--", ".", ":(exclude)policy/relay.json")
      policyOnly = true
    } catch { /* An unknown live artifact or code change keeps the normal spacing. */ }
  }
  await writeFile(output, bytes)
  const result = { commit, policy: { format: policy.format, revision: policy.revision, digest }, policyOnly,
    ...(overridden ? { override: override.trim() } : {}) }
  const line = JSON.stringify(result)
  if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, `\nPolicy deploy guard\n\n\`\`\`json\n${line}\n\`\`\`\n`, { flag: "a" })
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root, output, versionUrl, override] = process.argv.slice(2)
  try { console.log(JSON.stringify(await prepare({ root, output, versionUrl, override }))) }
  catch (error) { console.error(`error: ${error.message}`); process.exitCode = 1 }
}
