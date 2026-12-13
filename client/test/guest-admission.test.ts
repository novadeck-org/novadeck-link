// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { test } from "node:test"
import type { SecureChannel } from "../src/channel.ts"
import { Admission } from "../src/guest/admission.ts"
import type { DeviceRow } from "../src/guest/pin-store.ts"
import type { Vault } from "../src/guest/vault.ts"
import { generateHostKey } from "../src/host/index.ts"

const key = generateHostKey().publicKey
const runnerId = crypto.randomUUID()
const view = { add: [{ hostKey: key, runnerId }], drop: [] }
const row = { id: "phone" } as DeviceRow
const fixture = () => {
  const closures: unknown[] = []
  const secure = {
    ended: null, close: (code: number, reason: string) => closures.push({ code, reason }),
  } as unknown as SecureChannel
  const admission = new Admission({ generation: "g", key } as Vault, secure)
  return { admission, closures }
}

test("a control before proof or from another Noise peer closes without storage", () => {
  for (const before of [true, false]) {
    const { admission, closures } = fixture()
    if (!before) admission.sent(row)
    admission.receive(before ? view : { add: [{ runnerId, hostKey: generateHostKey().publicKey }], drop: [] })
    assert.deepEqual(closures, [{ code: 4006, reason: "protocol" }])
  }
})

test("success needs the initial view before the matching reply, even for a delayed wire hook", async () => {
  for (const fault of ["no-control", "late-control", "no-reply", "wrong-row", "wrong-id"]) {
    const { admission, closures } = fixture()
    admission.sent(row)
    if (fault !== "no-control" && fault !== "late-control") admission.receive(view)
    if (fault !== "no-reply") admission.answer()
    if (fault === "late-control") admission.receive(view)
    await assert.rejects(admission.accept(fault === "wrong-row" ? { ...row } : row,
      fault === "wrong-id" ? crypto.randomUUID() : runnerId), { kind: "protocol" })
    assert.deepEqual(closures, [{ code: 4006, reason: "protocol" }])
  }
})
