// SPDX-License-Identifier: GPL-3.0-or-later
// Contract 2 §2.10 (draft 2): page.manifest's answer carries the manifest as its body, up to 4 MiB;
// a real build's manifest is far over the 64 KiB a header may be.
import "./node-page.ts"
import assert from "node:assert/strict"
import { test } from "node:test"

import { utf8 } from "../src/bytes.ts"
import { LinkError } from "../src/guest/index.ts"
import { drive, pair, world } from "./fixture.ts"

test("a ~300-file build whose manifest is over 64 KiB: fetchBuild gets every file", async () => {
  const w = world()
  w.runner.files.clear()
  for (let i = 0; i < 300; i++) w.runner.files.set(`assets/chunks/some-rather-long-module-name-${i}-${"x".repeat(80)}.js`, utf8(`export const n = ${i}\n`))
  const manifestBytes = utf8(JSON.stringify(w.runner.manifest())).length
  assert.ok(manifestBytes > 64 * 1024, `manifest ${manifestBytes} bytes`)
  const { guest } = await w.guest()
  await pair(w, guest)
  const build = await drive(w.clock, guest.fetchBuild())
  assert.equal(build.manifest.files.length, 300)
  assert.equal(build.files.size, 300)
  assert.equal(build.manifest.build, "b1")
})

test("a manifest over 4 MiB is refused by the host, never sent", async () => {
  const w = world()
  w.runner.files.clear()
  for (let i = 0; i < 20_000; i++) w.runner.files.set(`f/${i}-${"y".repeat(200)}`, utf8("z"))
  const { guest } = await w.guest()
  await pair(w, guest)
  const r = await drive(w.clock, guest.fetchBuild().catch((e: unknown) => e))
  assert.ok(r instanceof LinkError && r.kind === "protocol", String(r))
})
