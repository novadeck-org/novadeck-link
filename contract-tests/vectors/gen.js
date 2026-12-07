// SPDX-License-Identifier: AGPL-3.0-or-later
// Writes r1.json: fixed-seed vectors for contract 1 (slot, knock, admission headers).
import { writeFileSync } from "node:fs";
import { admitHeader, ed25519FromSeed, knockOf, slotOf, b64u } from "../src/r1.js";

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
const out = {
  note: "Contract 1 (r1) vectors. Ed25519 per RFC 8032 from the seed; all byte strings hex unless named base64url.",
  slotKeySeed: seed.toString("hex"),
  slotPublicKey: key.publicKey.toString("hex"),
  slot,
  hostPublicKey: hostPublicKey.toString("hex"),
  knock: knock.toString("hex"),
  knockMessage: "knock " + b64u(knock),
  admissions: cases.map((c) => {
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
  }),
};
writeFileSync(new URL("./r1.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(slot, out.admissions.map((a) => a.headerLength));
