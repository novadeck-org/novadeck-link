// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { test } from "node:test"
import { relayRoute } from "../src/discovery.ts"

const old = { relay: "novadeck-link", protocols: ["r1"], channels: [1] }
const current = { ...old, protocols: ["r1", "r2"], maxHosts: 16 }

test("fresh discovery selects a path independently of channel versions and list order", () => {
  for (const maxHosts of [1, 16, 65]) {
    for (const protocols of [["r2"], ["r2", "r1"], ["r1", "r3", "r2"]]) {
      assert.deepEqual(relayRoute(200, { ...current, protocols, maxHosts, channels: [65535, 1], extra: 7 }), { protocol: "r2", maxHosts })
    }
  }
  assert.deepEqual(relayRoute(200, old), { protocol: "r1" })
  for (const protocols of [["r3"], ["r1", "r3"]]) {
    assert.deepEqual(relayRoute(200, { ...old, protocols }), { error: "update-relay" })
    assert.deepEqual(relayRoute(200, { ...current, protocols }), { error: "update-relay" })
  }
})

test("bad discovery never selects r1", () => {
  assert.equal(relayRoute(503, old), null)
  for (const body of [null, {}, { ...old, maxHosts: 1 }, { ...old, protocols: ["r1", "r2"] }, { ...old, relay: "x" }]) {
    assert.equal(relayRoute(200, body), null)
  }
  for (const maxHosts of [null, "16", 0, 66, 1.5, true]) assert.equal(relayRoute(200, { ...current, maxHosts }), null)
  for (const protocols of [null, [], "r1", ["r1", "r1"], ["r2", 1], ["r1", "r01"], ["r0"], ["r1 "], ["r2\n"]]) {
    assert.equal(relayRoute(200, { ...current, protocols }), null)
  }
  for (const channels of [null, [], [1, 1], [1, "2"], [1, 0], [1, 65536], [1, 1.5]]) {
    assert.equal(relayRoute(200, { ...old, channels }), null)
  }
})
