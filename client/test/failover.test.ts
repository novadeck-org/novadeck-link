// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict"
import { test } from "node:test"
import { adviseClose } from "../src/close.ts"
import { LinkError } from "../src/guest/error.ts"
import { remaining } from "../src/guest/failover.ts"

const batch = ["a", "b", "c"]
const rest = [["d"]]
const end = (code: number, reason: string) => new LinkError("ended", adviseClose(code, reason, true))

test("busy and timeout split the outstanding batch, full and offline skip it", () => {
  for (const reason of ["busy", "timeout"]) {
    assert.deepEqual(remaining(end(4001, reason), "r2", batch, undefined, rest), [["a", "b"], ["c"], ["d"]])
    assert.deepEqual(remaining(end(4001, reason), "r2", ["a"], undefined, rest), rest)
  }
  for (const error of [end(4000, "offline"), end(4001, "pairs"), end(4001, "full")]) {
    assert.deepEqual(remaining(error, "r2", batch, undefined, rest), rest)
  }
})

test("post-selection failures exclude just the chosen pin, with no retry through terminal outcomes", () => {
  for (const kind of ["host-refused", "protocol", "retired", "handshake"] as const) {
    assert.deepEqual(remaining(new LinkError(kind), "r2", batch, "b", rest), [["a", "c"], ["d"]])
  }
  for (const error of [end(4001, "busy retry=3"), end(4007, "drained"), new LinkError("storage"),
    new LinkError("aborted"), new LinkError("unpaired"), new LinkError("unresolved")]) {
    assert.throws(() => remaining(error, "r2", batch, "b", rest), err => err === error)
  }
})

test("r1 advances only on a refused knock", () => {
  assert.deepEqual(remaining(end(4002, "unknown-phone"), "r1", ["a"], undefined, rest), rest)
  for (const error of [end(4002, "moved"), end(4000, "offline"), new LinkError("handshake")]) {
    assert.throws(() => remaining(error, "r1", ["a"], undefined, rest), err => err === error)
  }
})
