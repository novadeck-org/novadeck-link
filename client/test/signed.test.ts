// SPDX-License-Identifier: GPL-3.0-or-later
import "./node-page.ts"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { sha256 } from "@noble/hashes/sha2.js"
import { hex, utf8 } from "../src/bytes.ts"
import { decodeSigned, encodeSigned } from "../src/signed.ts"
import { apiVersion } from "../src/guest/index.ts"
import { LinkError } from "../src/guest/index.ts"
import { drive, pair, world } from "./fixture.ts"

const vector = async () => {
  const read = async (path: string) => new Uint8Array(await readFile(new URL(`../../loader/test/signed/vector/${path}`, import.meta.url)))
  return { statement: await read("build.statement"), manifest: await read("build.manifest"), signature: await read("build.sig") }
}

test("signed fetchBuild preserves the shared vector bytes and waits before all file requests", async () => {
  assert.equal(apiVersion, 2)
  const w = world()
  const raw = await vector()
  w.runner.bootstrap.signed = () => raw
  w.runner.files.clear()
  const parsed = JSON.parse(new TextDecoder().decode(raw.manifest)) as { files: { path: string; file: string }[] }
  for (const { path, file } of parsed.files) w.runner.files.set(path, new Uint8Array(await readFile(new URL(`../../loader/test/signed/vector/web/${file}`, import.meta.url))))
  const requested: { path: string; id: string | undefined }[] = []
  w.runner.bootstrap.file = (_device, path, id) => {
    requested.push({ path, id })
    return w.runner.files.get(path)
  }
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let sawManifest = false
  const { guest } = await w.guest()
  await pair(w, guest)
  const fetching = guest.fetchBuild({ onManifest: async envelope => {
    assert.deepEqual(decodeSigned(envelope), raw)
    sawManifest = true
    await held
  } })
  await drive(w.clock, (async () => { while (!sawManifest) await w.clock.advance(50) })())
  await w.clock.advance(500)
  assert.equal(requested.length, 0)
  release()
  const build = await drive(w.clock, fetching)
  assert.deepEqual(build.signed, encodeSigned(raw))
  assert.equal(build.manifest.build, hex(sha256(raw.statement)))
  assert.equal(build.files.size, 3)
  assert.ok(requested.every(({ id }) => id === hex(sha256(raw.statement))))
})

test("a denied signed preflight sends zero file requests", async () => {
  const w = world()
  w.runner.bootstrap.signed = vector
  let files = 0
  w.runner.bootstrap.file = () => { files++; return utf8("unexpected") }
  const { guest } = await w.guest()
  await pair(w, guest)
  const denied = new Error("policy")
  await assert.rejects(drive(w.clock, guest.fetchBuild({ onManifest: () => { throw denied } })), error => error === denied)
  assert.equal(files, 0)
})

test("unknown-op stays connected and awaits the hook before legacy fallback", async () => {
  const w = world()
  let manifests = 0
  w.runner.bootstrap.manifest = () => { manifests++; return w.runner.manifest() }
  const { guest } = await w.guest()
  await pair(w, guest)
  const session = await drive(w.clock, guest.bootstrap())
  assert.equal(await drive(w.clock, session.signed()), null)
  assert.ok(await drive(w.clock, session.manifest()))
  session.close()
  manifests = 0
  const build = await drive(w.clock, guest.fetchBuild({ onManifest: async signed => {
    assert.equal(signed, null)
    assert.equal(manifests, 0)
    await Promise.resolve()
  } }))
  assert.equal(build.signed, undefined)
  assert.equal(manifests, 1)
  assert.equal(build.files.size, w.runner.files.size)
})

test("a denied unknown-op fallback requests neither legacy manifest nor files", async () => {
  const w = world()
  let requests = 0
  w.runner.bootstrap.manifest = () => { requests++; return w.runner.manifest() }
  w.runner.bootstrap.file = () => { requests++; return undefined }
  const { guest } = await w.guest()
  await pair(w, guest)
  await assert.rejects(drive(w.clock, guest.fetchBuild({ onManifest: signed => {
    assert.equal(signed, null)
    throw new Error("release")
  } })), /release/)
  assert.equal(requests, 0)
})

test("a failed signed call does not downgrade and legacy retired has a stable error", async () => {
  const w = world()
  w.runner.bootstrap.signed = () => { throw new Error("damaged") }
  let manifests = 0
  w.runner.bootstrap.manifest = () => { manifests++; return { refused: "retired" } }
  const { guest } = await w.guest()
  await pair(w, guest)
  await assert.rejects(drive(w.clock, guest.fetchBuild({ onManifest: () => assert.fail("hook on refused call") })), error => error instanceof LinkError && error.kind === "protocol")
  assert.equal(manifests, 0)
  await assert.rejects(drive(w.clock, guest.fetchBuild()), error => error instanceof LinkError && error.kind === "retired")
})

test("one bootstrap connection pins its signed build across later host changes", async () => {
  const w = world()
  const raw = await vector()
  let calls = 0
  w.runner.bootstrap.signed = () => { calls++; return raw }
  let selected: string | undefined
  w.runner.bootstrap.file = (_device, _path, id) => { selected = id; return utf8("file") }
  const { guest } = await w.guest()
  await pair(w, guest)
  const session = await drive(w.clock, guest.bootstrap())
  const first = await drive(w.clock, session.signed())
  raw.statement.fill(0)
  assert.deepEqual(await drive(w.clock, session.signed()), first)
  await drive(w.clock, session.file("index.html"))
  assert.equal(selected, hex(sha256(decodeSigned(first).statement)))
  assert.equal(calls, 1)
  session.close()
})

test("the parsed signed build id replaces a manifest's own build claim", async () => {
  const w = world()
  const raw = { statement: utf8("statement with significant whitespace \n"), manifest: utf8(JSON.stringify(w.runner.manifest())) }
  w.runner.bootstrap.signed = () => raw
  const { guest } = await w.guest()
  await pair(w, guest)
  const build = await drive(w.clock, guest.fetchBuild({ onManifest: signed => { assert.ok(signed) } }))
  assert.equal(build.manifest.build, hex(sha256(raw.statement)))
  assert.notEqual(build.manifest.build, w.runner.manifest().build)
  assert.equal(build.signed?.signature, undefined)
})

test("the signed envelope bound counts raw bytes before base64", () => {
  const max = 4 * 1024 * 1024
  for (const size of [max - 1, max]) {
    const raw = { statement: new Uint8Array(size - 1), manifest: utf8(" ") }
    assert.deepEqual(decodeSigned(encodeSigned(raw)), raw)
  }
  assert.throws(() => encodeSigned({ statement: new Uint8Array(max), manifest: utf8(" ") }))
  assert.throws(() => decodeSigned({ statement: Buffer.alloc(max).toString("base64"), manifest: "IA==" }))
  assert.throws(() => decodeSigned({ statement: "IA=", manifest: "IA==" }))
})
