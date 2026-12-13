// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { test } from "node:test"
import { relayRoute } from "../src/discovery.ts"

const base = { relay: "novadeck-link", protocols: ["v1"], channels: [2] }
const current = { ...base, maxHosts: 16 }

test("fresh discovery selects a path independently of channel versions and list order", () => {
  for (const maxHosts of [1, 16, 65]) {
    for (const protocols of [["v1"], ["v2", "v1"], ["v1", "v3", "v2"]]) {
      assert.deepEqual(relayRoute(200, { ...current, protocols, maxHosts, channels: [65535, 1], extra: 7 }), { protocol: "v1", maxHosts })
    }
  }
  for (const protocols of [["v2"], ["r1", "r2"]]) {
    assert.deepEqual(relayRoute(200, { ...base, protocols }), { error: "update-relay" })
    assert.deepEqual(relayRoute(200, { ...current, protocols }), { error: "update-relay" })
  }
})

test("invalid discovery prevents dialing", () => {
  assert.equal(relayRoute(503, base), null)
  for (const body of [null, {}, base, { ...base, relay: "x" }]) {
    assert.equal(relayRoute(200, body), null)
  }
  for (const maxHosts of [null, "16", 0, 66, 1.5, true]) assert.equal(relayRoute(200, { ...current, maxHosts }), null)
  for (const protocols of [null, [], "v1", ["v1", "v1"], ["v2", 1], ["v1", "v01"], ["v0"], ["v1 "], ["v2\n"]]) {
    assert.equal(relayRoute(200, { ...current, protocols }), null)
  }
  for (const channels of [null, [], [1, 1], [1, "2"], [1, 0], [1, 65536], [1, 1.5]]) {
    assert.equal(relayRoute(200, { ...current, channels }), null)
  }
})
