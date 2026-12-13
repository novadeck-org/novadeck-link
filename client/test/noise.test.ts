// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { fromHex, hex } from "../src/bytes.ts"
import { CipherState, Initiator, keyPairFrom, NoiseError, Responder } from "../src/noise.ts"

type Vector = {
  init_prologue: string
  init_ephemeral: string
  init_remote_static: string
  resp_static: string
  resp_ephemeral: string
  handshake_hash: string
  messages: { payload: string; ciphertext: string }[]
}
const { vectors } = JSON.parse(
  readFileSync(new URL("./vectors/cacophony-nk.json", import.meta.url), "utf8"),
) as { vectors: Vector[] }

test("cacophony Noise_NK_25519_ChaChaPoly_SHA256 vectors", () => {
  assert.ok(vectors.length > 0)
  for (const v of vectors) {
    const prologue = fromHex(v.init_prologue)
    const initiator = new Initiator(prologue, fromHex(v.init_remote_static), keyPairFrom(fromHex(v.init_ephemeral)))
    const responder = new Responder(prologue, keyPairFrom(fromHex(v.resp_static)), keyPairFrom(fromHex(v.resp_ephemeral)))
    const [m1, m2, ...rest] = v.messages
    const c1 = initiator.writeMessage1(fromHex(m1!.payload))
    assert.equal(hex(c1), m1!.ciphertext)
    assert.equal(hex(responder.readMessage1(c1)), m1!.payload)
    const w2 = responder.writeMessage2(fromHex(m2!.payload))
    assert.equal(hex(w2.message), m2!.ciphertext)
    const read = initiator.readMessage2(w2.message)
    assert.equal(hex(read.payload), m2!.payload)
    assert.equal(hex(read.transport.handshakeHash), v.handshake_hash)
    assert.equal(hex(w2.transport.handshakeHash), v.handshake_hash)
    // Transport messages alternate, initiator first.
    rest.forEach((m, i) => {
      const [sender, receiver] = i % 2 === 0 ? [read.transport, w2.transport] : [w2.transport, read.transport]
      const sealed = sender.send.seal(fromHex(m.payload))
      assert.equal(hex(sealed), m.ciphertext)
      assert.equal(hex(receiver.receive.open(sealed)), m.payload)
    })
  }
})

test("a gap, a repeat or a forged tag fails to open", () => {
  const host = keyPairFrom(new Uint8Array(32).fill(7))
  const pair = () => {
    const i = new Initiator(new Uint8Array([1]), host.publicKey)
    const r = new Responder(new Uint8Array([1]), host)
    r.readMessage1(i.writeMessage1())
    const w = r.writeMessage2()
    return { guest: i.readMessage2(w.message).transport, host: w.transport }
  }
  const p = pair()
  const a = p.guest.send.seal(new Uint8Array([1]))
  const b = p.guest.send.seal(new Uint8Array([2]))
  assert.throws(() => p.host.receive.open(b), NoiseError) // gap
  const q = pair()
  const x = q.guest.send.seal(new Uint8Array([1]))
  q.host.receive.open(x)
  assert.throws(() => q.host.receive.open(x), NoiseError) // repeat
  const r = pair()
  const y = r.guest.send.seal(new Uint8Array([1]))
  y[0]! ^= 1
  assert.throws(() => r.host.receive.open(y), NoiseError) // forged
  void a
})

test("a different prologue fails the handshake", () => {
  const host = keyPairFrom(new Uint8Array(32).fill(9))
  const i = new Initiator(new Uint8Array([1, 2]), host.publicKey)
  const r = new Responder(new Uint8Array([1, 3]), host)
  assert.throws(() => r.readMessage1(i.writeMessage1()), NoiseError)
})

test("the last counter is used neither to seal nor to open (security review 12-09, finding 7)", () => {
  const key = new Uint8Array(32).fill(7)
  const last = 0xffffffffffffffffn
  const sender = new CipherState(key, last - 1n)
  const receiver = new CipherState(key, last - 1n)
  assert.deepEqual(receiver.open(sender.seal(new Uint8Array([1]))), new Uint8Array([1]))
  assert.throws(() => sender.seal(new Uint8Array([2])), /nonce exhausted/)
  // A message sealed under the last counter elsewhere is refused before decrypting.
  assert.throws(() => receiver.open(new Uint8Array(17)), /nonce exhausted/)
})
