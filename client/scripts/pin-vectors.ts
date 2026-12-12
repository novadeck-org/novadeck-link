// SPDX-License-Identifier: GPL-3.0-or-later
// node scripts/pin-vectors.ts > test/vectors/channel-v2.json
import { p256 } from "@noble/curves/nist.js"
import { hex, utf8 } from "../src/bytes.ts"
import { encodeData, encodeMode } from "../src/frames.ts"
import { encodeOffer, encodeSelection, prologue } from "../src/negotiate.ts"
import { Initiator, keyPairFrom, Responder } from "../src/noise.ts"
import { encodePins, hostId } from "../src/pins.ts"
import { deviceIdOf, encodeToken, wireMessage } from "../src/proofs.ts"

const slot = "cc5gqlek2e2rhfy6rnliqgvlrp"
const origin = `https://${slot}.novadeck.link`
const seed = (n: number) => new Uint8Array(32).fill(n)
const host = (n: number) => ({
  runnerId: `12345678-1234-4321-8123-00000000000${n}`,
  hostKey: keyPairFrom(seed(n)).publicKey,
})
const [a, b, c] = [host(1), host(2), host(3)]
const device = seed(4)
const publicKey = p256.getPublicKey(device, false)
const deviceId = deviceIdOf(publicKey)
const run = (n: number) => {
  const guestEphemeral = seed(10 + n)
  const hostEphemeral = seed(20 + n)
  const offer = encodeOffer([1, 2])
  const selection = encodeSelection(2)
  const p = prologue(offer, selection, slot, origin)
  const staticKey = keyPairFrom(seed(n))
  const i = new Initiator(p, staticKey.publicKey, keyPairFrom(guestEphemeral))
  const r = new Responder(p, staticKey, keyPairFrom(hostEphemeral))
  const m1 = i.writeMessage1()
  r.readMessage1(m1)
  const { message: m2, transport: ht } = r.writeMessage2()
  const { transport: gt } = i.readMessage2(m2)
  const proof = wireMessage(gt.handshakeHash)
  const signature = p256.sign(proof, device, { prehash: true })
  const request = utf8(JSON.stringify({ token: encodeToken({ deviceId, signature }) }))
  const reply = utf8(JSON.stringify({ ok: true }))
  const guest = [encodeMode("wire"), encodeData(true, false, false, request.length, request)]
  const pins = n === 1 ? { add: [a, b], drop: [] } : { add: [b, c], drop: [a.hostKey] }
  const server = [encodePins(pins), encodeData(true, false, false, reply.length, reply)]
  return {
    name: n === 1 ? "A introduces B" : "B drops A and introduces C",
    hostStaticSecret: hex(seed(n)), hostStaticPublic: hex(staticKey.publicKey),
    guestEphemeralSecret: hex(guestEphemeral), hostEphemeralSecret: hex(hostEphemeral),
    offer: hex(offer), selection: hex(selection), prologue: hex(p),
    message1: hex(m1), message2: hex(m2), handshakeHash: hex(gt.handshakeHash),
    proof: hex(proof), signature: hex(signature),
    guestToHost: guest.map((f, nonce) => ({ nonce, plaintext: hex(f), ciphertext: hex(gt.send.seal(f)) })),
    hostToGuest: server.map((f, nonce) => ({ nonce, plaintext: hex(f), ciphertext: hex(ht.send.seal(f)) })),
  }
}
console.log(JSON.stringify({
  protocol: "Noise_NK_25519_ChaChaPoly_SHA256", slot, origin,
  deviceId, devicePublic: hex(publicKey),
  hosts: [a, b, c].map(({ hostKey, runnerId }) => ({ runnerId, hostKey: hex(hostKey), knock: hostId(hostKey) })),
  cases: [run(1), run(2)],
}, null, 2))
