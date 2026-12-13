// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { checkPolicy, digestOf, prepare, readPolicy } from "./policy.mjs"

const baseline = { format: 1, revision: 1, mode: "any", keys: [], floor: "0.0.0", revoked: [] }
const raw = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
const live = (revision, digest, commit = "a".repeat(40)) => ({ relay: "novadeck-link", commit, policy: { format: 1, revision, digest } })
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

test("format, revision and byte identity guard rollback and policy changes", () => {
  const policy = { ...baseline, revision: 3 }
  const digest = digestOf(raw(policy))
  assert.doesNotThrow(() => checkPolicy(policy, digest, 1, live(3, digest)))
  assert.doesNotThrow(() => checkPolicy(policy, digest, 1, live(2, "b".repeat(64))))
  assert.throws(() => checkPolicy(policy, digest, null, live(3, digest)), /format/)
  assert.throws(() => checkPolicy(policy, digest, 0, live(3, digest)), /format/)
  assert.throws(() => checkPolicy(policy, digest, 1, live(4, digest)), /newer/)
  assert.throws(() => checkPolicy(policy, digest, 1, live(3, digestOf(Buffer.from(`${raw(policy)}\n`)))), /changed policy/)
  assert.doesNotThrow(() => checkPolicy(policy, digest, 1, { relay: "novadeck-link", commit: "a".repeat(40) }))
  assert.throws(() => checkPolicy(policy, digest, 1, { relay: "novadeck-link", commit: "a".repeat(40), policy: null }), /unreadable/)
})

test("policy schema refuses unknown keys, private keys, duplicate ids and invalid floor", async () => {
  assert.deepEqual(await readPolicy(raw(baseline)), baseline)
  for (const change of [{ mode: ["missing"] }, { floor: "1.0" }, { revoked: ["bad"] }, { revision: 0 },
    { keys: [{ id: "key", jwk: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "secret" } }] }]) {
    await assert.rejects(readPolicy(raw({ ...baseline, ...change })))
  }
})

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), "relay-policy-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  git(root, "init", "-b", "main")
  git(root, "config", "user.name", "Policy test")
  git(root, "config", "user.email", "policy-test@example.invalid")
  await mkdir(join(root, "policy"))
  await mkdir(join(root, "loader/dist"), { recursive: true })
  await writeFile(join(root, "loader/dist/policy-format.json"), "1\n")
  await writeFile(join(root, "code.txt"), "artifact\n")
  await writeFile(join(root, "policy/relay.json"), raw(baseline))
  git(root, "add", "policy", "code.txt")
  git(root, "commit", "-m", "initial")
  const first = git(root, "rev-parse", "HEAD")
  return { root, first, output: join(root, "snapshot.json") }
}

test("an earlier artifact receives main's revocation and key removal with exact bytes", async t => {
  const { root, first, output } = await repository(t)
  const policy = { ...baseline, revision: 2, mode: "release", revoked: ["c".repeat(64)] }
  await writeFile(join(root, "policy/relay.json"), raw(policy))
  git(root, "add", "policy")
  git(root, "commit", "-m", "revoke build and remove signer")
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
  git(root, "checkout", "--detach", first)
  const result = await prepare({ root, output, fetchVersion: async () => live(2, digestOf(raw(policy)), first) })
  assert.equal(result.commit, first)
  assert.equal(result.policyOnly, false)
  assert.deepEqual(await readFile(output), raw(policy))
  assert.equal(result.policy.digest, digestOf(raw(policy)))
  assert.equal(JSON.parse(await readFile(output)).keys.length, 0)
  assert.deepEqual(JSON.parse(await readFile(output)).revoked, ["c".repeat(64)])
})

test("only a policy change bypasses spacing, after the artifact format guard", async t => {
  const { root, first, output } = await repository(t)
  const changed = { ...baseline, revision: 2, mode: "release" }
  await writeFile(join(root, "policy/relay.json"), raw(changed))
  git(root, "add", "policy")
  git(root, "commit", "-m", "tighten policy")
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
  const fetchVersion = async () => live(1, digestOf(raw(baseline)), first)
  assert.equal((await prepare({ root, output, fetchVersion })).policyOnly, true)
  await writeFile(join(root, "code.txt"), "new code\n")
  git(root, "add", "code.txt")
  git(root, "commit", "-m", "code")
  assert.equal((await prepare({ root, output, fetchVersion })).policyOnly, false)
  await rm(join(root, "loader/dist/policy-format.json"))
  await assert.rejects(prepare({ root, output, fetchVersion, override: "outage" }), /format/)
})

test("outage override is explicit and recorded without bypassing readable policy guards", async t => {
  const { root, output } = await repository(t)
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
  const failed = async () => { throw new Error("offline") }
  await assert.rejects(prepare({ root, output, fetchVersion: failed }), /explicit outage override/)
  const accepted = await prepare({ root, output, fetchVersion: failed, override: "relay unavailable during incident" })
  assert.equal(accepted.override, "relay unavailable during incident")
  assert.equal(accepted.policyOnly, false)
  await assert.rejects(prepare({ root, output, fetchVersion: async () => live(3, "a".repeat(64)), override: "outage" }), /newer/)
})

async function run(command, args, options = {}) {
  const child = spawn(command, args, { ...options, signal: AbortSignal.timeout(30_000) })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", bytes => { stdout += bytes })
  child.stderr.on("data", bytes => { stderr += bytes })
  const [code] = await once(child, "close")
  return { code, stdout, stderr }
}

async function versionServer(t, answer, headers = () => ({})) {
  const server = createServer((request, response) => {
    if (request.url === "/version") response.writeHead(200, { "content-type": "application/json", ...headers() }).end(JSON.stringify(answer()))
    else response.writeHead(503).end("stop after version")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

test("deploy.sh dry run injects main's policy into an older artifact and refuses a pre-policy artifact", async t => {
  const { root, first, output } = await repository(t)
  const policy = { ...baseline, revision: 2, mode: "release", revoked: ["c".repeat(64)] }
  await writeFile(join(root, "policy/relay.json"), raw(policy))
  git(root, "add", "policy")
  git(root, "commit", "-m", "tighten")
  git(root, "remote", "add", "origin", root)
  git(root, "checkout", "--detach", first)
  await mkdir(join(root, "cloudflare/scripts"), { recursive: true })
  for (const name of ["deploy.sh", "lib.sh", "policy.mjs", "spacing.sh"]) {
    await writeFile(join(root, "cloudflare/scripts", name), await readFile(new URL(name, import.meta.url)))
  }
  await mkdir(join(root, "loader/src/serve"), { recursive: true })
  await writeFile(join(root, "loader/src/serve/relay-policy.ts"), await readFile(new URL("../../loader/src/serve/relay-policy.ts", import.meta.url)))
  await mkdir(join(root, "cloudflare/node_modules/.bin"), { recursive: true })
  const argsFile = join(root, "wrangler-args.json")
  await writeFile(join(root, "cloudflare/node_modules/.bin/wrangler"), `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))\n`, { mode: 0o755 })
  const credentials = join(root, "credentials")
  await writeFile(credentials, "CLOUDFLARE_API_TOKEN=test-only\nCLOUDFLARE_ACCOUNT_ID=test-only\n", { mode: 0o600 })
  const versionUrl = await versionServer(t, () => live(2, digestOf(raw(policy)), first))
  const options = { env: { ...process.env, RELAY_VERSION_URL: `${versionUrl}/version`, POLICY_SNAPSHOT: output } }
  const args = [join(root, "cloudflare/scripts/deploy.sh"), "--built", "--dry-run", credentials]
  const result = await run("bash", args, options)
  assert.equal(result.code, 0, result.stderr)
  const passed = JSON.parse(await readFile(argsFile, "utf8"))
  assert.equal(passed.includes("--dry-run"), true)
  assert.equal(passed.includes(`RELAY_POLICY:${raw(policy).toString()}`), true)
  assert.equal(passed.includes(`COMMIT:${first}`), true)
  assert.deepEqual(await readFile(output), raw(policy))
  await rm(join(root, "loader/dist/policy-format.json"))
  const refused = await run("bash", args, options)
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /artifact cannot enforce/)
})

test("the deployment workflow extracts main's tools and records the explicit outage reason", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/deploy.yml", import.meta.url), "utf8")
  assert.match(workflow, /git archive origin\/main cloudflare\/scripts contract-tests/)
  assert.match(workflow, /bash "\$RUNNER_TEMP\/relay-main\/cloudflare\/scripts\/deploy\.sh"/)
  assert.match(workflow, /OUTAGE_REASON: \$\{\{ inputs.allow_unreadable_version \}\}/)
  assert.match(workflow, /scripts\/smoke\.ts" --commit "\$DEPLOY_COMMIT" --policy "\$RUNNER_TEMP\/relay-policy\.json"/)
})

test("smoke retries a stale commit and refuses missing or mismatched policy", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "relay-smoke-test-"))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const policyFile = join(scratch, "policy.json")
  await writeFile(policyFile, raw(baseline))
  // Virtualize just the deployment retry delay, preserving and recording its required cadence.
  const timers = join(scratch, "timers.mjs")
  const delays = join(scratch, "delays.jsonl")
  await writeFile(timers, `import {appendFileSync} from "node:fs"; const original = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...args) => { if (ms >= 180000) { appendFileSync(${JSON.stringify(delays)}, JSON.stringify(ms) + "\\n"); return original(fn, 1, ...args) } return original(fn, ms, ...args) };`)
  const sha = "d".repeat(40)
  const version = { ...live(1, digestOf(raw(baseline)), sha), protocols: ["v1"], maxHosts: 16, channels: [2], configured: true, layout: "wildcard" }
  let responses = []
  let reads = 0
  let retryAfter
  const origin = await versionServer(t, () => { reads++; return responses.shift() ?? version }, () => retryAfter ? { "retry-after": retryAfter } : {})
  const script = fileURLToPath(new URL("../../contract-tests/scripts/smoke.ts", import.meta.url))
  const args = ["--import", timers, script, "--origin", origin, "--commit", sha, "--policy", policyFile]
  responses = [{ ...version, commit: "e".repeat(40) }, version]
  const accepted = await run(process.execPath, args)
  assert.equal(accepted.code, 1) // The mock deliberately stops at /v1/state.
  assert.equal(JSON.parse(accepted.stdout).steps.version.ok, true, accepted.stdout + accepted.stderr)
  assert.equal(reads, 2)
  for (const policy of [undefined, null, { ...version.policy, digest: "f".repeat(64) }, { ...version.policy, revision: 2 }]) {
    responses = Array(3).fill({ ...version, policy })
    const refused = await run(process.execPath, args)
    assert.equal(refused.code, 1)
    assert.equal(JSON.parse(refused.stdout).steps.version.ok, false, refused.stdout + refused.stderr)
  }
  retryAfter = "240"
  responses = [{ ...version, commit: "e".repeat(40) }, version]
  const delayed = await run(process.execPath, args)
  assert.equal(JSON.parse(delayed.stdout).steps.version.ok, true)
  assert.deepEqual((await readFile(delays, "utf8")).trim().split("\n").map(Number), [...Array(9).fill(180_000), 240_000])
})


// Every external command in this harness is local or replaced with a recording stub.
async function finalCheckHarness(t, { initialPolicyOnly = false, onWait = () => "", onDns = () => "" } = {}) {
  const { root, first, output } = await repository(t)
  await writeFile(join(root, "code.txt"), "another artifact\n")
  git(root, "add", "code.txt")
  git(root, "commit", "-m", "another artifact")
  const another = git(root, "rev-parse", "HEAD")
  const policy = { ...baseline, revision: 2, mode: "release" }
  await writeFile(join(root, "policy/relay.json"), raw(policy))
  git(root, "add", "policy")
  git(root, "commit", "-m", "policy two")
  git(root, "remote", "add", "origin", root)
  git(root, "checkout", "--detach", first)
  const state = join(root, "live.json")
  await writeFile(state, JSON.stringify(live(initialPolicyOnly ? 1 : 2, digestOf(raw(initialPolicyOnly ? baseline : policy)), first)))
  const scripts = join(root, "cloudflare/scripts")
  await mkdir(scripts, { recursive: true })
  for (const name of ["deploy.sh", "lib.sh", "policy.mjs"]) {
    await writeFile(join(scripts, name), await readFile(new URL(name, import.meta.url)))
  }
  await mkdir(join(root, "loader/src/serve"), { recursive: true })
  await writeFile(join(root, "loader/src/serve/relay-policy.ts"), await readFile(new URL("../../loader/src/serve/relay-policy.ts", import.meta.url)))
  const calls = join(root, "wrangler.jsonl")
  await mkdir(join(root, "cloudflare/node_modules/.bin"), { recursive: true })
  await writeFile(join(root, "cloudflare/node_modules/.bin/wrangler"), `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n")
`, { mode: 0o755 })
  const waits = join(root, "waits")
  const hookContext = { root, first, another, state }
  await writeFile(join(scripts, "wait.cjs"), `require("node:fs").appendFileSync(${JSON.stringify(waits)}, "wait\\n");\n${onWait(hookContext)}`)
  await writeFile(join(scripts, "spacing.sh"), `#!/usr/bin/env bash\nnode "${join(scripts, "wait.cjs")}"\n`)
  const bin = join(root, "bin")
  await mkdir(bin)
  await writeFile(join(bin, "curl"), `#!/usr/bin/env node
if (process.argv.some(arg => arg.includes("zones?name="))) { ${onDns(hookContext)} }
console.log(JSON.stringify({result:[{id:"test-zone",name:"*.novadeck.link"}]}))
`, { mode: 0o755 })
  const credentials = join(root, "credentials")
  await writeFile(credentials, "CLOUDFLARE_API_TOKEN=test-only\nCLOUDFLARE_ACCOUNT_ID=test-only\n", { mode: 0o600 })
  const versionUrl = await versionServer(t, () => JSON.parse(readFileSync(state, "utf8")))
  const result = await run("bash", [join(scripts, "deploy.sh"), "--built", credentials], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RELAY_VERSION_URL: `${versionUrl}/version`, POLICY_SNAPSHOT: output },
  })
  return { ...result, root, output, waits, calls: (await readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

const advanceMain = ({ root, first }, policy) => `(() => {
  const {execFileSync} = require("node:child_process");
  const git = (...args) => execFileSync("git", ["-C", ${JSON.stringify(root)}, ...args], {stdio:"pipe"});
  git("checkout", "main");
  require("node:fs").writeFileSync(${JSON.stringify(join(root, "policy/relay.json"))}, ${JSON.stringify(raw(policy).toString())});
  git("add", "policy"); git("commit", "-m", "new policy while waiting");
  git("checkout", "--detach", ${JSON.stringify(first)});
})();`

test("the final deploy and smoke snapshot receive policy changes made during spacing", async t => {
  const latest = { ...baseline, revision: 3, mode: "release", revoked: ["f".repeat(64)] }
  const result = await finalCheckHarness(t, { onWait: context => advanceMain(context, latest) })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(result.calls.length, 2)
  assert.equal(result.calls[0].includes("--dry-run"), true)
  assert.equal(result.calls[1].includes(`RELAY_POLICY:${raw(latest)}`), true)
  assert.deepEqual(await readFile(result.output), raw(latest))
})

test("the final guard refuses a newer live revision learned after spacing", async t => {
  const result = await finalCheckHarness(t, { onWait: ({ state, first }) =>
    `require("node:fs").writeFileSync(${JSON.stringify(state)}, ${JSON.stringify(JSON.stringify(live(4, "f".repeat(64), "a".repeat(40))))});` })
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /live policy revision is newer/)
  assert.equal(result.calls.length, 1)
})

test("a policy-only shortcut lost during DNS triggers spacing and another policy refresh", async t => {
  const latest = { ...baseline, revision: 3, mode: "release", revoked: ["f".repeat(64)] }
  const previous = { ...baseline, revision: 2, mode: "release" }
  const result = await finalCheckHarness(t, {
    initialPolicyOnly: true,
    onDns: ({ state, another }) => `require("node:fs").writeFileSync(${JSON.stringify(state)}, ${JSON.stringify(JSON.stringify(live(2, digestOf(raw(previous)), another)))});`,
    onWait: context => advanceMain(context, latest),
  })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(await readFile(result.waits, "utf8"), "wait\n")
  assert.match(result.stdout, /no longer permits the spacing shortcut/)
  assert.equal(result.calls[1].includes(`RELAY_POLICY:${raw(latest)}`), true)
  assert.deepEqual(await readFile(result.output), raw(latest))
})
