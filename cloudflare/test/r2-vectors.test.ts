// SPDX-License-Identifier: AGPL-3.0-or-later
// A fixed clock lets us verify the independent vectors without weakening the live relay's clock check.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { b64uEncode, readSettings, verifyAdmit } from "@novadeck-link/relay";

const vectors = JSON.parse(readFileSync(new URL("../../contract-tests/vectors/r2.json", import.meta.url), "utf8"));

it("format 2 signatures cover both rebind lengths and the largest owner admission", async () => {
  for (const a of vectors.admissions) {
    const single = a.rebind !== null;
    const settings = await readSettings({ DOMAIN: single ? "" : "novadeck.link", MODE: a.secret ? "owner" : "open", ADMIT_SECRET: a.secret });
    const result = await verifyAdmit(a.header, settings, a.origin, single ? null : vectors.slot, a.minute * 60000, "r2");
    assert.deepEqual(result, {
      slot: vectors.slot, minute: a.minute, nonce: b64uEncode(Buffer.from(a.nonce, "hex")),
      instance: b64uEncode(Buffer.from(a.instance, "hex")), rebind: a.rebind,
      secretHash: settings.secretHash, knock: b64uEncode(Buffer.from(vectors.knock, "hex")),
    }, a.name);
    assert.equal(Buffer.from(a.header, "base64url").toString("hex"), a.bytes);
  }
  assert.equal(vectors.admissions.at(-1).header.length, 602);
});

it("format, slot and clock refusals take precedence over a bad signature", async () => {
  const settings = await readSettings({ MODE: "open", DOMAIN: "novadeck.link" });
  const a = vectors.admissions[0];
  for (const r of vectors.refusals) {
    const result = await verifyAdmit(r.header, settings, a.origin, vectors.slot, a.minute * 60000, r.path === "/r1/host" ? "r1" : "r2");
    assert.ok("status" in result);
    assert.equal(result.status + " " + result.reason, r.expect);
  }
});
