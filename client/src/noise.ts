// SPDX-License-Identifier: GPL-3.0-or-later
// Noise_NK_25519_ChaChaPoly_SHA256 (Noise rev 34), on @noble/curves and @noble/ciphers.
// Only what NK needs: the guest is the initiator and knows the host's static key.

import { chacha20poly1305 } from "@noble/ciphers/chacha.js"
import { x25519 } from "@noble/curves/ed25519.js"
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"

import { concat, equal, own, utf8, type Bytes } from "./bytes.ts"

export const protocolName = "Noise_NK_25519_ChaChaPoly_SHA256"
const DHLEN = 32
const TAGLEN = 16
export const maxNoiseMessage = 65535

export class NoiseError extends Error {
  override name = "NoiseError"
}

const hkdf2 = (ck: Uint8Array, ikm: Uint8Array): [Bytes, Bytes] => {
  const temp = hmac(sha256, ck, ikm)
  const out1 = hmac(sha256, temp, new Uint8Array([1]))
  const out2 = hmac(sha256, temp, concat(out1, new Uint8Array([2])))
  return [own(out1), own(out2)]
}

const nonceBytes = (n: bigint): Bytes => {
  const out = new Uint8Array(12)
  new DataView(out.buffer).setBigUint64(4, n, true)
  return out
}

/** A transport direction: a key and its message counter. Messages must be sealed and opened in
 *  order; a gap, a repeat or a forgery fails to open. */
export class CipherState {
  #key: Bytes | null
  #n: bigint

  /** `n` is the next message's counter: 0 but in tests. */
  constructor(key: Bytes | null = null, n = 0n) {
    this.#key = key
    this.#n = n
  }

  get hasKey(): boolean {
    return this.#key !== null
  }

  seal(plaintext: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Bytes {
    if (this.#key === null) return own(plaintext)
    if (this.#n >= 0xffffffffffffffffn) throw new NoiseError("nonce exhausted")
    const out = chacha20poly1305(this.#key, nonceBytes(this.#n), ad).encrypt(plaintext)
    this.#n++
    return own(out)
  }

  open(ciphertext: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Bytes {
    if (this.#key === null) return own(ciphertext)
    if (ciphertext.length < TAGLEN) throw new NoiseError("short message")
    // As seal: the last counter (2^64 - 1) is never used (Noise §5.1), on either side.
    if (this.#n >= 0xffffffffffffffffn) throw new NoiseError("nonce exhausted")
    let out: Uint8Array
    try {
      out = chacha20poly1305(this.#key, nonceBytes(this.#n), ad).decrypt(ciphertext)
    } catch {
      throw new NoiseError("tag")
    }
    this.#n++
    return own(out)
  }
}

class SymmetricState {
  ck: Bytes
  h: Bytes
  cipher = new CipherState()

  constructor() {
    const name = utf8(protocolName)
    // The name is exactly HASHLEN (32) bytes, so h = name, padded with nothing.
    this.h = name.length <= 32 ? own(concat(name, new Uint8Array(32 - name.length))) : own(sha256(name))
    this.ck = own(this.h)
  }

  mixHash(data: Uint8Array): void {
    this.h = own(sha256(concat(this.h, data)))
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf2(this.ck, ikm)
    this.ck = ck
    this.cipher = new CipherState(k)
  }

  encryptAndHash(plaintext: Uint8Array): Bytes {
    const out = this.cipher.seal(plaintext, this.h)
    this.mixHash(out)
    return out
  }

  decryptAndHash(ciphertext: Uint8Array): Bytes {
    const out = this.cipher.open(ciphertext, this.h)
    this.mixHash(ciphertext)
    return out
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, new Uint8Array(0))
    return [new CipherState(k1), new CipherState(k2)]
  }
}

export type KeyPair = { readonly secretKey: Uint8Array; readonly publicKey: Uint8Array }

export const generateKeyPair = (): KeyPair => {
  const secretKey = x25519.utils.randomSecretKey()
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) }
}

export const keyPairFrom = (secretKey: Uint8Array): KeyPair => ({
  secretKey,
  publicKey: x25519.getPublicKey(secretKey),
})

const dh = (secretKey: Uint8Array, publicKey: Uint8Array): Bytes => {
  if (publicKey.length !== DHLEN) throw new NoiseError("bad public key")
  let shared: Uint8Array
  try {
    shared = x25519.getSharedSecret(secretKey, publicKey)
  } catch {
    throw new NoiseError("bad public key")
  }
  // A low-order point gives all zeros; refuse it rather than key on a known value.
  if (equal(shared, new Uint8Array(DHLEN))) throw new NoiseError("bad public key")
  return own(shared)
}

export type Transport = {
  /** This side's sending cipher. */
  readonly send: CipherState
  /** This side's receiving cipher. */
  readonly receive: CipherState
  /** The handshake hash, `h` after the last handshake message. */
  readonly handshakeHash: Bytes
}

/** The guest's side: `-> e, es` then `<- e, ee`. */
export class Initiator {
  #s = new SymmetricState()
  #e: KeyPair
  #rs: Uint8Array
  #step = 0

  constructor(prologue: Uint8Array, remoteStatic: Uint8Array, ephemeral: KeyPair = generateKeyPair()) {
    if (remoteStatic.length !== DHLEN) throw new NoiseError("bad public key")
    this.#rs = remoteStatic
    this.#e = ephemeral
    this.#s.mixHash(prologue)
    this.#s.mixHash(remoteStatic)
  }

  writeMessage1(payload: Uint8Array = new Uint8Array(0)): Bytes {
    if (this.#step !== 0) throw new NoiseError("out of order")
    this.#step = 1
    this.#s.mixHash(this.#e.publicKey)
    this.#s.mixKey(dh(this.#e.secretKey, this.#rs))
    return concat(this.#e.publicKey, this.#s.encryptAndHash(payload))
  }

  readMessage2(message: Uint8Array): { payload: Bytes; transport: Transport } {
    if (this.#step !== 1) throw new NoiseError("out of order")
    this.#step = 2
    if (message.length < DHLEN + TAGLEN) throw new NoiseError("short message")
    const re = message.subarray(0, DHLEN)
    this.#s.mixHash(re)
    this.#s.mixKey(dh(this.#e.secretKey, re))
    const payload = this.#s.decryptAndHash(message.subarray(DHLEN))
    const [c1, c2] = this.#s.split()
    return { payload, transport: { send: c1, receive: c2, handshakeHash: own(this.#s.h) } }
  }
}

/** The host's side: reads `-> e, es`, writes `<- e, ee`. */
export class Responder {
  #s = new SymmetricState()
  #static: KeyPair
  #e: KeyPair
  #re: Uint8Array | null = null
  #step = 0

  constructor(prologue: Uint8Array, staticKey: KeyPair, ephemeral: KeyPair = generateKeyPair()) {
    this.#static = staticKey
    this.#e = ephemeral
    this.#s.mixHash(prologue)
    this.#s.mixHash(staticKey.publicKey)
  }

  readMessage1(message: Uint8Array): Bytes {
    if (this.#step !== 0) throw new NoiseError("out of order")
    this.#step = 1
    if (message.length < DHLEN + TAGLEN) throw new NoiseError("short message")
    const re = message.subarray(0, DHLEN)
    this.#re = own(re)
    this.#s.mixHash(re)
    this.#s.mixKey(dh(this.#static.secretKey, re))
    return this.#s.decryptAndHash(message.subarray(DHLEN))
  }

  writeMessage2(payload: Uint8Array = new Uint8Array(0)): { message: Bytes; transport: Transport } {
    if (this.#step !== 1 || this.#re === null) throw new NoiseError("out of order")
    this.#step = 2
    this.#s.mixHash(this.#e.publicKey)
    this.#s.mixKey(dh(this.#e.secretKey, this.#re))
    const message = concat(this.#e.publicKey, this.#s.encryptAndHash(payload))
    const [c1, c2] = this.#s.split()
    return { message, transport: { send: c2, receive: c1, handshakeHash: own(this.#s.h) } }
  }
}
