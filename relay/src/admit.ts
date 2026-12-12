// SPDX-License-Identifier: AGPL-3.0-or-later
// The admission header (PROTOCOL.md §1.4): parse, then the stateless checks (slot, clock,
// signature, secret). Replay and the binding are the slot's (slot.ts).

import { ascii, b64uDecode, b64uEncode, equalBytes, sha256Hex, slotOf, SLOT_RE } from "./bytes.ts";
import type { Protocol } from "./slot.ts";
import type { Settings } from "./settings.ts";

export const ADMIT_HEADER = "novadeck-tunnel-admit";
export const MAX_ADMIT_CHARS = 1024;
const PREFIX = ascii("novadeck-tunnel admit");

export interface ParsedAdmit {
  slotKey: Uint8Array;
  minute: number;
  nonce: Uint8Array;
  instance: Uint8Array;
  knock: Uint8Array;
  /** null: no rebind; "": expected no binding; else the expected slot. */
  rebind: string | null;
  /** Header bytes [0, S): what the signature covers after the prefix and origin. */
  fields: Uint8Array;
  signature: Uint8Array;
  secret: Uint8Array;
}

/** What the slot needs from a verified admission. Plain JSON, so it can cross to a Durable Object. */
export interface Admission {
  slot: string;
  minute: number;
  nonce: string;
  instance: string;
  knock: string;
  rebind: string | null;
  /** SHA-256 of the secret it was admitted under (owner mode), hex. */
  secretHash: string | null;
}

export function parseAdmit(header: string | null, protocol: Protocol = "r1"): ParsedAdmit | null {
  if (!header || header.length > MAX_ADMIT_CHARS) return null;
  const b = b64uDecode(header);
  if (!b || b.length < 102 + 64 + 2) return null;
  if (b[0] !== (protocol === "r2" ? 2 : 1)) return null;
  const flags = b[1]!;
  if (flags & ~1) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 102;
  let rebind: string | null = null;
  if (flags & 1) {
    const n = b[o]!;
    if (n !== 0 && n !== 26) return null;
    if (b.length < o + 1 + n + 64 + 2) return null;
    rebind = new TextDecoder().decode(b.subarray(o + 1, o + 1 + n));
    if (n === 26 && !SLOT_RE.test(rebind)) return null;
    o += 1 + n;
  }
  const S = o;
  const signature = b.subarray(S, S + 64);
  const m = view.getUint16(S + 64);
  if (b.length !== S + 64 + 2 + m) return null;
  return {
    slotKey: b.subarray(2, 34),
    minute: view.getUint32(34),
    nonce: b.subarray(38, 54),
    instance: b.subarray(54, 70),
    knock: b.subarray(70, 102),
    rebind,
    fields: b.subarray(0, S),
    signature,
    secret: b.subarray(S + 66),
  };
}

export type AdmitRefusal = { status: number; reason: string };

/**
 * Checks 2–6 of §1.4 (configured and rate are the caller's). `hostSlot` is the hostname's slot in
 * the wildcard layout, null in single.
 */
export async function verifyAdmit(
  header: string | null,
  settings: Settings,
  origin: string,
  hostSlot: string | null,
  now: number,
  protocol: Protocol = "r1",
): Promise<Admission | AdmitRefusal> {
  const p = parseAdmit(header, protocol);
  if (!p) return { status: 400, reason: "malformed" };
  const slot = await slotOf(p.slotKey);
  if (hostSlot !== null && slot !== hostSlot) return { status: 400, reason: "slot" };
  if (Math.abs(p.minute - Math.floor(now / 60000)) > 1) return { status: 401, reason: "clock" };
  const o = ascii(origin);
  const signed = new Uint8Array(PREFIX.length + 2 + o.length + p.fields.length);
  signed.set(PREFIX, 0);
  new DataView(signed.buffer).setUint16(PREFIX.length, o.length);
  signed.set(o, PREFIX.length + 2);
  signed.set(p.fields, PREFIX.length + 2 + o.length);
  let ok = false;
  try {
    const key = await crypto.subtle.importKey("raw", new Uint8Array(p.slotKey), { name: "Ed25519" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "Ed25519" }, key, new Uint8Array(p.signature), signed);
  } catch {
    ok = false;
  }
  if (!ok) return { status: 401, reason: "signature" };
  let secretHash: string | null = null;
  if (settings.mode === "owner") {
    if (!settings.secret || !equalBytes(p.secret, settings.secret)) return { status: 401, reason: "secret" };
    secretHash = await sha256Hex(p.secret);
  }
  return {
    slot,
    minute: p.minute,
    nonce: b64uEncode(p.nonce),
    instance: b64uEncode(p.instance),
    knock: b64uEncode(p.knock),
    rebind: settings.layout === "single" ? p.rebind : null,
    secretHash,
  };
}

export const isRefusal = (x: Admission | AdmitRefusal): x is AdmitRefusal => "status" in x;
