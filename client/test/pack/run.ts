// SPDX-License-Identifier: GPL-3.0-or-later
// The packed package, as a consumer gets it. `pnpm test:pack` (needs the npm registry for the
// @noble dependencies, and Playwright's Chromium).
//  1. `pnpm pack` (prepack builds), then the tarball's file list, licence lines and manifest.
//  2. A scratch project outside the workspace installs the tarball with npm.
//  3. Node imports each entry by its package name: the exports map, nothing else reachable.
//  4. TypeScript resolves each entry's types, under `nodenext` and under `bundler`, with lib checks on.
//  5. The client suite runs with the public entries taken from the installed package (hooks.ts).
//  6. The browser check runs the same way, in Chromium: host and guest bundled from the package.
//     The installed guest uses its own IndexedDB store. Fixtures inspect rows through src/.
// Opens no port. The scratch folder is removed unless a step fails. With LINK_PACK_OUT set to a
// folder, the tested tarball is copied there (the publish workflow attaches that file to the release).
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const client = fileURLToPath(new URL("../..", import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), "link-client-pack-"))
const tsc = join(client, "node_modules/.bin/tsc")

const run = (command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => {
  const r = spawnSync(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: "inherit" })
  assert.equal(r.status, 0, `${command} ${args.join(" ")} failed (scratch kept at ${scratch})`)
}

// ── 1. Pack ──────────────────────────────────────────────────────────────────────────────────────
const packs = join(scratch, "packs")
mkdirSync(packs)
run("pnpm", ["pack", "--pack-destination", packs], { cwd: client })
const [tarball, ...more] = execFileSync("ls", [packs], { encoding: "utf8" }).trim().split("\n")
assert.ok(tarball !== undefined && more.length === 0, "one tarball")
const tgz = join(packs, tarball)
const files = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" }).trim().split("\n").map((f) => f.replace(/^package\//, "")).sort()

const meta = ["API.md", "CHANGELOG.md", "LICENSE", "README.md", "package.json"]
const strays = files.filter((f) => !meta.includes(f) && (!/^dist\/.+\.(js|d\.ts)$/.test(f) || /(^|\/)test|\.test\./.test(f)))
assert.deepEqual(strays, [], "only dist's .js and .d.ts (no tests), API.md, CHANGELOG.md, LICENSE, README.md and package.json")
for (const f of meta) assert.ok(files.includes(f), `${f} is in the tarball`)
const scripts = files.filter((f) => f.endsWith(".js"))
for (const js of scripts) assert.ok(files.includes(js.replace(/\.js$/, ".d.ts")), `${js} has its declarations`)

execFileSync("tar", ["-xzf", tgz, "-C", packs])
const unpacked = join(packs, "package")
for (const f of files.filter((f) => f.startsWith("dist/"))) {
  const first = readFileSync(join(unpacked, f), "utf8").split("\n", 1)[0]
  assert.equal(first, "// SPDX-License-Identifier: GPL-3.0-or-later", `${f} starts with its licence line`)
}
assert.match(readFileSync(join(unpacked, "LICENSE"), "utf8"), /^\s*GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/)
const manifest = JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8")) as {
  name: string; license: string; type: string; exports: Record<string, { types: string; default: string }>; dependencies: Record<string, string>
}
assert.equal(manifest.name, "@novadeck/link-client")
assert.equal(manifest.license, "GPL-3.0-or-later")
assert.equal(manifest.type, "module")
assert.deepEqual(Object.keys(manifest.exports), [".", "./host", "./guest", "./peer"])
for (const [entry, target] of Object.entries(manifest.exports)) {
  assert.ok(files.includes(target.types.slice(2)) && files.includes(target.default.slice(2)), `${entry}'s files are in the tarball`)
}
const source = JSON.parse(readFileSync(join(client, "package.json"), "utf8")) as { dependencies: Record<string, string> }
assert.deepEqual(manifest.dependencies, source.dependencies, "the dependencies as in client/package.json")
for (const [name, version] of Object.entries(manifest.dependencies)) {
  assert.match(name, /^@noble\//, `${name}: only @noble dependencies`)
  assert.match(version, /^\d+\.\d+\.\d+$/, `${name} pinned to an exact version`)
}
console.log(`ok tarball: ${tarball}, ${files.length} files, licence lines, exports and pinned dependencies`)

// ── 2. Install in a scratch project ─────────────────────────────────────────────────────────────
const project = join(scratch, "consumer")
mkdirSync(project)
writeFileSync(join(project, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module", dependencies: { "@novadeck/link-client": `file:${tgz}` } }))
writeFileSync(join(project, ".npmrc"), "")
// Its own npm config and cache: nothing read from or written to the user's.
const npmEnv = { ...process.env, npm_config_userconfig: join(project, ".npmrc"), npm_config_cache: join(scratch, "npm-cache"), npm_config_update_notifier: "false" }
run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], { cwd: project, env: npmEnv })
console.log("ok install: npm installed the tarball and its dependencies in a project outside the workspace")

// ── 3. Node imports each entry by its package name ──────────────────────────────────────────────
const expected = {
  "@novadeck/link-client": ["Close", "adviseClose", "b64u", "channelVersions", "deviceIdOf", "fromB64u", "oldestSafeVersion", "parseReason"],
  "@novadeck/link-client/host": ["Close", "admissionHeader", "adviseClose", "b64u", "bootstrapOps", "channelVersions", "createHost", "generateHostKey", "generateSlotKey", "knockOf", "oldestSafeVersion", "parseKeyToken", "slotOf", "wsDial"],
  "@novadeck/link-client/guest": ["Close", "LinkError", "adviseClose", "apiVersion", "channelVersions", "deleteStorage", "openGuest", "requestPair", "requestUnpair", "stored"],
  "@novadeck/link-client/peer": ["LinkError", "checkPeer", "openPeer"],
}
writeFileSync(join(project, "imports.mjs"), `
import assert from "node:assert/strict"
const expected = ${JSON.stringify(expected)}
for (const [name, keys] of Object.entries(expected)) assert.deepEqual(Object.keys(await import(name)).sort(), keys, name)
await assert.rejects(import("@novadeck/link-client/dist/noise.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
const host = await import("@novadeck/link-client/host")
assert.ok(host.bootstrapOps.includes("page.signed"))
const guest = await import("@novadeck/link-client/guest")
assert.equal(guest.apiVersion, 2)
assert.deepEqual(guest.channelVersions, [2])
assert.equal(guest.requestPair(), false)
assert.equal(guest.requestUnpair(), false)
const shared = await import("@novadeck/link-client")
const slot = host.generateSlotKey()
assert.match(host.slotOf(slot.publicKey), /^[a-z2-7]{26}$/)
assert.equal(host.knockOf(host.generateHostKey().publicKey).length, 32)
assert.deepEqual(shared.fromB64u(shared.b64u(new Uint8Array([1, 2, 3]))), new Uint8Array([1, 2, 3]))
`)
run("node", ["imports.mjs"], { cwd: project })
console.log("ok node: each entry imports by name with exactly its exports; deep imports are refused")

// ── 4. Types, as a consumer's TypeScript resolves them ──────────────────────────────────────────
writeFileSync(join(project, "consumer.ts"), `
import { Close, adviseClose, b64u, type Ending } from "@novadeck/link-client"
import { admissionHeader, bootstrapOps, createHost, generateHostKey, wsDial, type AdmissionOptions, type Host, type HostEvent, type HostOptions, type PinSet, type SignedBuild, type WsClass } from "@novadeck/link-client/host"
import { LinkError, openGuest, requestPair, requestUnpair, type Guest, type GuestOptions, type SignedEnvelope, type WebSocketLike, type WireConnection } from "@novadeck/link-client/guest"
import { checkPeer, openPeer, type PeerConnection, type PeerOptions, type PeerProof } from "@novadeck/link-client/peer"
// @ts-expect-error: only the four entries are exported
import "@novadeck/link-client/dist/noise.js"

export const ending: Ending = adviseClose(Close.lost, "heartbeat", true)
export const text: string = b64u(generateHostKey().publicKey)
export const supportsSigned: boolean = bootstrapOps.includes("page.signed")
export const made = (options: HostOptions): Host => createHost(options)
export const pooled = (options: HostOptions, runnerId: string, pins: (id: string) => PinSet) => {
  const host = createHost({ ...options, pool: { runnerId, pins } })
  host.fencePins()
  host.resumePins()
  host.refreshPins()
}
export const joined = (options: PeerOptions): Promise<PeerConnection> => openPeer(options)
export const proven = (proof: string, hash: Uint8Array): PeerProof | null => checkPeer(proof, hash)
export const admit = (options: AdmissionOptions) => admissionHeader(options)
export const noProtocol: "protocol" extends keyof AdmissionOptions ? false : true = true
export const version = (wire: WireConnection): "v1" => wire.relay
export const dial = (ws: WsClass) => wsDial(ws)
export const open = (options: GuestOptions): Promise<Guest> => openGuest(options)
// The consumer surface omits simulator hooks on both the named type and the function.
type PublicKeys = keyof GuestOptions | keyof Parameters<typeof openGuest>[0]
type Simulation = "clock" | "webSocket" | "pace"
export const publicOnly: Extract<PublicKeys, Simulation> extends never ? true : false = true
export const accepted = async (guest: Guest, runnerId: string) => {
  const { channel, deviceId, acceptWire } = await guest.connect()
  await acceptWire({ channel, deviceId, runnerId, name: "Studio" })
  const name: string | undefined = (await guest.hosts())[0]?.name
  const routed: boolean = requestPair() || requestUnpair()
  return { name, routed }
}
export const signedBytes: SignedBuild = { statement: new Uint8Array(), manifest: new Uint8Array() }
export const signedEnvelope: SignedEnvelope = { statement: "", manifest: "" }
export const signedHandler: NonNullable<HostOptions["bootstrap"]["signed"]> = () => signedBytes
export const buildFiles = (guest: Guest) => guest.fetchBuild({ onManifest: async envelope => {
  const checked: SignedEnvelope | null = envelope
  void checked
} })
export const kind = (e: unknown) => (e instanceof LinkError ? e.kind : null)
export type Seen = [HostEvent, WebSocketLike, WireConnection]
`)
const tsconfig = (module: string, moduleResolution: string) => JSON.stringify({
  compilerOptions: { module, moduleResolution, target: "es2024", lib: ["es2024", "dom", "dom.iterable"], types: [], strict: true, noEmit: true, skipLibCheck: false },
  files: ["consumer.ts"],
})
writeFileSync(join(project, "tsconfig.nodenext.json"), tsconfig("nodenext", "nodenext"))
writeFileSync(join(project, "tsconfig.bundler.json"), tsconfig("esnext", "bundler"))
run(tsc, ["-p", "tsconfig.nodenext.json"], { cwd: project })
run(tsc, ["-p", "tsconfig.bundler.json"], { cwd: project })
console.log("ok types: every entry's declarations check (nodenext and bundler, lib checks on)")

// ── 5 and 6. The suite and the browser check, against the package ───────────────────────────────
const packedEnv = { ...process.env, LINK_PACKED: project }
const probe = spawnSync("node", ["--import", "./test/pack/hooks.ts", "--input-type=module", "-e",
  `console.log(import.meta.resolve(${JSON.stringify(join(client, "src/host/index.ts"))}))`], { cwd: client, env: packedEnv, encoding: "utf8" })
assert.equal(probe.stdout.trim(), pathToFileURL(join(project, "node_modules/@novadeck/link-client/dist/host/index.js")).href, "the hook redirects src/host")
rmSync(join(project, "redirects.log"))
run("node", ["--import", "./test/pack/hooks.ts", "--test", "--test-concurrency=4", "test/**/*.test.ts"], { cwd: client, env: packedEnv })
const redirects = readFileSync(join(project, "redirects.log"), "utf8").trim().split("\n")
const processes = new Set(redirects.map((line) => line.split(" ")[0])).size
const targets = new Set(redirects.map((line) => line.split(" ")[1]))
// The tests import host, guest and peer (no test file imports the shared entry; steps 3 and 4 cover it).
assert.deepEqual([...targets].sort(), [
  "@novadeck/link-client/guest", "@novadeck/link-client/host", "@novadeck/link-client/peer",
], "host, guest and peer were taken from the package")
assert.ok(processes > 1, "the test files' own processes took the hook")
const testFiles = readdirSync(join(client, "test"), { recursive: true }).filter((f) => String(f).endsWith(".test.ts"))
console.log(`ok suite: the client tests pass with the entries from the package (${processes} processes of ${testFiles.length} test files redirected)`)
run("node", ["test/browser/run.ts"], { cwd: client, env: packedEnv })

const out = process.env["LINK_PACK_OUT"]
if (out) {
  mkdirSync(out, { recursive: true })
  copyFileSync(tgz, join(out, tarball))
  console.log(`ok kept: ${join(out, tarball)}`)
}
rmSync(scratch, { recursive: true, force: true })
console.log("ok pack")
