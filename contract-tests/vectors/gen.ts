// SPDX-License-Identifier: AGPL-3.0-or-later
// Writes v1.json: fixed-seed vectors for contract 1 (slot, knock, admission headers).
import { writeFileSync } from "node:fs";
import { admitHeader, ed25519FromSeed, knockOf, slotOf, b64u } from "../src/v1.ts";

const seed = Buffer.alloc(32, 0x11);
const key = ed25519FromSeed(seed);
const hostPublicKey = Buffer.alloc(32, 0x22);
const slot = slotOf(key.publicKey);
const knock = knockOf(hostPublicKey);
const common = { key, minute: 29418720, nonce: Buffer.alloc(16, 0x33), instance: Buffer.alloc(16, 0x44), knock };
const cases = [
  { name: "open, wildcard", origin: `https://${slot}.novadeck.link` },
  { name: "owner, wildcard, secret", origin: `https://${slot}.novadeck.link`, secret: "s".repeat(32) },
  { name: "owner, single, rebind from no binding", origin: "https://relay.example.workers.dev", rebind: "", secret: "s".repeat(32) },
  { name: "owner, single, rebind, largest", origin: "https://relay.example.workers.dev", rebind: "abcdefghijklmnopqrstuvwxyz", secret: "s".repeat(256) },
];
const out: Record<string, unknown> = {
  note: "Contract 1 (v1) vectors. Ed25519 per RFC 8032 from the seed; all byte strings hex unless named base64url.",
  slotKeySeed: seed.toString("hex"),
  slotPublicKey: key.publicKey.toString("hex"),
  slot,
  hostPublicKey: hostPublicKey.toString("hex"),
  knock: knock.toString("hex"),
  knockMessage: "open " + b64u(knock),
  admissions: admissions(),
};
function admissions() {
  return cases.map((c) => {
    const { header, signed, bytes } = admitHeader({ ...common, ...c });
    return {
      name: c.name,
      origin: c.origin,
      minute: common.minute,
      nonce: common.nonce.toString("hex"),
      instance: common.instance.toString("hex"),
      rebind: c.rebind ?? null,
      secret: c.secret ?? "",
      signed: signed.toString("hex"),
      bytes: bytes.toString("hex"),
      header,
      headerLength: header.length,
    };
  });
}
// Refusals. Checked against a fresh open-mode wildcard relay on the vector slot's hostname: every
// header here is from a fixed past minute, so one that parses gets `401 clock` (parsing and the slot
// come first), and one that doesn't gets `400 malformed`.
const origin = `https://${slot}.novadeck.link`;
const base = admitHeader({ ...common, origin }).bytes;
const rebound = (expected: string) => admitHeader({ ...common, origin, rebind: expected }).bytes;
const b64std = (b: Buffer) => b.toString("base64").replace(/=+$/, "");
const lastBitsSet = (() => {
  // base has 168 bytes: 224 chars, no spare bits. Drop a byte to get 2 spare bits, then set them.
  const shorter = b64u(base.subarray(0, base.length - 1));
  const last = shorter[shorter.length - 1]!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return shorter.slice(0, -1) + alphabet[alphabet.indexOf(last) | 3];
})();
out.refusals = [
  { name: "trailing byte", header: b64u(Buffer.concat([base, Buffer.from([0])])), expect: "400 malformed" },
  { name: "flags bit 1", header: b64u(Buffer.concat([Buffer.from([1, 2]), base.subarray(2)])), expect: "400 malformed" },
  { name: "format 2", header: b64u(Buffer.concat([Buffer.from([2]), base.subarray(1)])), expect: "400 malformed" },
  { name: "rebind n=5", header: b64u(Buffer.concat([base.subarray(0, 1), Buffer.from([1]), base.subarray(2, 102), Buffer.from([5]), Buffer.from("abcde"), base.subarray(102)])), expect: "400 malformed" },
  { name: "rebind, uppercase expected slot", header: b64u(rebound("ABCDEFGHIJKLMNOPQRSTUVWXYZ")), expect: "400 malformed" },
  { name: "padded", header: b64u(base) + "=", expect: "400 malformed" },
  { name: "standard base64 alphabet", header: b64std(Buffer.from(base.map((x, i) => (i === 3 ? 0xfb : x)))), expect: "400 malformed" },
  { name: "non-canonical trailing bits", header: lastBitsSet, expect: "400 malformed" },
  { name: "secret sent in open mode (parses)", header: admitHeader({ ...common, origin, secret: "x".repeat(40) }).header, expect: "401 clock" },
  { name: "rebind to no binding (parses)", header: b64u(rebound("")), expect: "401 clock" },
];
// These cases run at the vector minute to distinguish signature and clock failures.
const wrongSlot = Buffer.from(base);
ed25519FromSeed(Buffer.alloc(32, 0x55)).publicKey.copy(wrongSlot, 2);
const wrongMinute = Buffer.from(base);
wrongMinute.writeUInt32BE(common.minute + 2, 34);
const wrongKnock = Buffer.from(base);
wrongKnock[70] ^= 1;
out.verificationRefusals = [
  { name: "different slot key", header: b64u(wrongSlot), expect: "400 slot" },
  { name: "two minutes ahead", header: b64u(wrongMinute), expect: "401 clock" },
  { name: "changed knock", header: b64u(wrongKnock), expect: "401 signature" },
];
writeFileSync(new URL("./v1.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(slot);
