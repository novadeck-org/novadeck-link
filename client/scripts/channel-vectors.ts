// SPDX-License-Identifier: GPL-3.0-or-later
// Writes test/vectors/channel-v1.json: known-answer vectors for contract 2's composition
// (negotiation bytes → prologue → Noise NK → first transport frames). Deterministic.
// Run: node scripts/channel-vectors.ts > test/vectors/channel-v1.json
import { hex, utf8 } from "../src/bytes.ts"
import { encodeData, encodeKeepalive, encodeMode, encodeCredit } from "../src/frames.ts"
import { encodeOffer, encodeSelection, prologue } from "../src/negotiate.ts"
import { Initiator, keyPairFrom, Responder } from "../src/noise.ts"
import { againMessage, bootstrapMessage, signInMessage, wireMessage, replacesMessage } from "../src/proofs.ts"

const fill = (b: number) => new Uint8Array(32).fill(b)
const hostStatic = keyPairFrom(fill(0x11))
const guestEphemeral = keyPairFrom(fill(0x22))
const hostEphemeral = keyPairFrom(fill(0x33))
const slot = "cc5gqlek2e2rhfy6rnliqgvlrp"
const origin = `https://${slot}.novadeck.link`

const run = (offer: number[], selection: number) => {
  const o = encodeOffer(offer)
  const s = encodeSelection(selection)
  const p = prologue(o, s, slot, origin)
  const i = new Initiator(p, hostStatic.publicKey, guestEphemeral)
  const r = new Responder(p, hostStatic, hostEphemeral)
  const m1 = i.writeMessage1()
  r.readMessage1(m1)
  const { message: m2, transport: ht } = r.writeMessage2()
  const { transport: gt } = i.readMessage2(m2)
  const guestFrames = [encodeMode("wire"), encodeData(true, false, false, 2, utf8("hi")), encodeCredit(262144)]
  const hostFrames = [encodeKeepalive(null), encodeKeepalive(fill(0x44)), encodeData(true, true, true, 5, new Uint8Array([1, 2, 3]))]
  return {
    offer: hex(o),
    selection: hex(s),
    prologue: hex(p),
    message1: hex(m1),
    message2: hex(m2),
    handshakeHash: hex(gt.handshakeHash),
    guestToHost: guestFrames.map((f) => ({ plaintext: hex(f), ciphertext: hex(gt.send.seal(f)) })),
    hostToGuest: hostFrames.map((f) => ({ plaintext: hex(f), ciphertext: hex(ht.send.seal(f)) })),
  }
}

const main = run([1], 1)
const h = Buffer.from(main.handshakeHash, "hex")
console.log(
  JSON.stringify(
    {
      note: "Contract 2 known-answer vectors. X25519 keys from the given secrets; all byte strings hex.",
      protocol: "Noise_NK_25519_ChaChaPoly_SHA256",
      slot,
      origin,
      hostStaticSecret: hex(fill(0x11)),
      hostStaticPublic: hex(hostStatic.publicKey),
      guestEphemeralSecret: hex(fill(0x22)),
      hostEphemeralSecret: hex(fill(0x33)),
      cases: [
        { name: "offer [1], selection 1", ...main },
        { name: "offer [1, 2, 7], selection 2", ...run([1, 2, 7], 2) },
      ],
      tampered: {
        note: "The guest sent offer [1, 2]; the host received [1]; both see selection 1. The handshake must fail: the host can't read message 1.",
        guestOffer: hex(encodeOffer([1, 2])),
        hostOffer: hex(encodeOffer([1])),
        selection: hex(encodeSelection(1)),
        guestPrologue: hex(prologue(encodeOffer([1, 2]), encodeSelection(1), slot, origin)),
        hostPrologue: hex(prologue(encodeOffer([1]), encodeSelection(1), slot, origin)),
      },
      origins: {
        note: "The origin's bytes in the prologue are its RFC 6454 serialization (location.origin). serialized null: not an origin, refused.",
        cases: [
          [origin, origin],
          [`HTTPS://${slot.toUpperCase()}.NovaDeck.Link`, origin],
          [`https://${slot}.novadeck.link:443`, origin],
          [`https://${slot}.novadeck.link/`, origin],
          [`http://${slot}.localhost:8787/`, `http://${slot}.localhost:8787`],
          [`https://${slot}.novadeck.link:8443`, `https://${slot}.novadeck.link:8443`],
          [`https://${slot}.novadeck.link/app`, null],
          [`https://${slot}.novadeck.link/?x=1`, null],
          [`https://user@${slot}.novadeck.link`, null],
          [`wss://${slot}.novadeck.link`, null],
          ["not an origin", null],
        ].map(([input, serialized]) => ({ input, serialized })),
      },
      signed: {
        note: "What the device key signs, over case 0's handshake hash; replaces = 32 × 0x55, nonce = 32 × 0x44, new key = 0x04 || 64 × 0x66.",
        wire: hex(wireMessage(h)),
        wireReplaces: hex(wireMessage(h, new Uint8Array(32).fill(0x55))),
        bootstrap: hex(bootstrapMessage(h)),
        again: hex(againMessage(fill(0x44), h)),
        signIn: hex(signInMessage(h)),
        replaces: hex(replacesMessage(new Uint8Array(65).fill(0x66).fill(4, 0, 1), h)),
      },
    },
    null,
    1,
  ),
)
