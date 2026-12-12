// SPDX-License-Identifier: AGPL-3.0-or-later
// Contract 1 (r1 and r2) encoders for the black-box suite: slot, knock, admission header.
// Independent of the relay builds on purpose: the suite checks them, it doesn't share their code.
import { createHash, createPrivateKey, createPublicKey, sign, randomBytes, type KeyObject } from "node:crypto";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

export function base32(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
export const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

export function slotOf(slotPublicKey: Uint8Array): string {
  return base32(sha256(slotPublicKey)).slice(0, 26);
}

export function knockOf(hostPublicKey: Uint8Array): Buffer {
  return sha256(Buffer.from("novadeck-tunnel knock", "ascii"), hostPublicKey);
}

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

export interface SlotKey {
  privateKey: KeyObject;
  publicKey: Buffer;
}

export function ed25519FromSeed(seed: Uint8Array): SlotKey {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicKey: spki.subarray(spki.length - 32) };
}

export function newSlotKey(): SlotKey {
  return ed25519FromSeed(randomBytes(32));
}

export interface AdmitInput {
  format?: 1 | 2;
  key: SlotKey;
  /** The slot's origin. */
  origin: string;
  minute: number;
  nonce?: Buffer;
  instance?: Buffer;
  knock: Buffer;
  /** Expected slot ("" = no binding); undefined or null = no rebind. */
  rebind?: string | null;
  secret?: Buffer | string;
}

export function admitHeader(o: AdmitInput): { header: string; signed: Buffer; bytes: Buffer } {
  const nonce = o.nonce ?? randomBytes(16);
  const instance = o.instance ?? randomBytes(16);
  const hasRebind = o.rebind !== undefined && o.rebind !== null;
  const parts: Buffer[] = [Buffer.from([o.format ?? 1, hasRebind ? 1 : 0]), o.key.publicKey];
  const minute = Buffer.alloc(4);
  minute.writeUInt32BE(o.minute >>> 0);
  parts.push(minute, nonce, instance, o.knock);
  if (hasRebind) {
    const exp = Buffer.from(o.rebind as string, "ascii");
    parts.push(Buffer.from([exp.length]), exp);
  }
  const fields = Buffer.concat(parts);
  const origin = Buffer.from(o.origin, "ascii");
  const olen = Buffer.alloc(2);
  olen.writeUInt16BE(origin.length);
  const signed = Buffer.concat([Buffer.from("novadeck-tunnel admit", "ascii"), olen, origin, fields]);
  const signature = sign(null, signed, o.key.privateKey);
  const secret = o.secret === undefined ? Buffer.alloc(0) : Buffer.from(o.secret);
  const slen = Buffer.alloc(2);
  slen.writeUInt16BE(secret.length);
  const bytes = Buffer.concat([fields, signature, slen, secret]);
  return { header: b64u(bytes), signed, bytes };
}

export const minuteNow = (ms = Date.now()): number => Math.floor(ms / 60000);
