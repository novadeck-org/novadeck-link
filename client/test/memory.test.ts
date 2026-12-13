// SPDX-License-Identifier: GPL-3.0-or-later
// Memory a peer can make an end spend before its checks run (security review 12-09, finding 6).
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { concat } from "../src/bytes.ts"
import { Assembly } from "../src/channel.ts"
import type { LinkError } from "../src/guest/index.ts"
import { Initiator, Responder } from "../src/noise.ts"
import { drive, pair, world } from "./fixture.ts"
import { rawGuest } from "./raw.ts"

test("a Noise message 1 that isn't 48 bytes is refused before any cryptography", async () => {
  const w = world()
  const write1 = Initiator.prototype.writeMessage1
  const read1 = Responder.prototype.readMessage1
  let reads = 0
  Initiator.prototype.writeMessage1 = function (this: Initiator) {
    return concat(write1.call(this), new Uint8Array(1))
  }
  Responder.prototype.readMessage1 = function (this: Responder, message: Uint8Array) {
    reads++
    return read1.call(this, message)
  }
  try {
    await assert.rejects(rawGuest(w))
    await w.clock.advance(500)
  } finally {
    Initiator.prototype.writeMessage1 = write1
    Responder.prototype.readMessage1 = read1
  }
  assert.equal(reads, 0, "the responder never decrypted it")
  assert.ok(w.events.some((e) => e.type === "closed" && e.code === 4006 && e.reason === "handshake"), JSON.stringify(w.events))
})

test("reassembly holds a message's bytes, not one copy per fragment, and never more than twice what came", () => {
  const total = 256 * 1024
  const a = new Assembly(true, total)
  const byte = new Uint8Array(1)
  for (let i = 0; i < total; i++) {
    byte[0] = i % 251
    assert.equal(a.add(byte), true)
    assert.ok(a.capacity <= Math.max(64 * 1024, 2 * a.length), `${a.capacity} held for ${a.length}`)
  }
  assert.equal(a.add(byte), false, "past the total")
  const whole = a.whole()
  assert.equal(whole.buffer.byteLength, total)
  assert.ok(whole.every((b, i) => b === i % 251))
})

test("a manifest over the build's limits is refused before any file is fetched", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  let fetched = 0
  const file = w.runner.bootstrap.file
  w.runner.bootstrap.file = (id, path) => {
    fetched++
    return file(id, path)
  }
  const entry = (path: string, size: number) => ({ path, size, sha256: "0".repeat(64), headers: { "content-type": "text/plain" } })
  const manifests = [
    // 4097 files.
    { build: "b", files: Array.from({ length: 4097 }, (_, i) => entry(`f${i}`, 1)) },
    // 257 MiB in all, each file within 40 MiB.
    { build: "b", files: Array.from({ length: 7 }, (_, i) => entry(`f${i}`, 37 * 1024 * 1024)) },
    // One file a byte over what one answer can carry.
    { build: "b", files: [entry("big", 40 * 1024 * 1024 - 64 * 1024 - 3)] },
    // A path twice.
    { build: "b", files: [entry("a", 1), entry("a", 1)] },
  ]
  for (const manifest of manifests) {
    w.runner.bootstrap.manifest = () => manifest
    const error = await drive(w.clock, guest.fetchBuild().catch((e: unknown) => e))
    assert.equal((error as LinkError).kind, "protocol")
  }
  assert.equal(fetched, 0)
})
