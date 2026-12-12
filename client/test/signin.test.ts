// SPDX-License-Identifier: GPL-3.0-or-later
// Sign-in (design §2): the order of checks, the lost answer, replaces, and the pin rules.
import assert from "node:assert/strict"
import { test } from "node:test"

import { b64u } from "../src/bytes.ts"
import { LinkError, memoryStorage, openTestGuest as openGuest, testStored as stored } from "../src/guest/engine.ts"
import { generateHostKey, knockOf } from "../src/host/index.ts"
import { drive, origin, pair, slot, wire, world } from "./fixture.ts"

test("two redemptions of one code at once: one signs in, the other is told `code`", async () => {
  const w = world()
  const a = await w.guest()
  const b = await w.guest()
  w.runner.codes.add("one")
  const [ra, rb] = await drive(w.clock, Promise.all([a.guest.signIn({ code: "one", name: "a" }), b.guest.signIn({ code: "one", name: "b" })]))
  const oks = [ra, rb].filter((r) => r.ok)
  assert.equal(oks.length, 1)
  assert.deepEqual([ra, rb].find((r) => !r.ok), { ok: false, reason: "code" })
  assert.equal(w.runner.devices.size, 1)
})

test("a lost answer: the same code again settles the pending key with hello, no new code needed", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  const lost = await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch((e: unknown) => e))
  assert.ok(lost instanceof LinkError && lost.kind === "ended", String(lost))
  const pendingDevice = await guest.device()
  assert.equal(pendingDevice?.state, "pending")
  assert.equal(w.runner.codes.has("c1"), false, "the code was spent on the computer")
  const again = await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }))
  assert.ok(again.ok)
  assert.equal(again.device.id, pendingDevice?.id, "the same key, not a fresh one")
  assert.equal((await storage.devices(origin)).length, 1)
})

test("a lost answer, then a reload with no code: settle() finishes the sign-in", async () => {
  const w = world()
  const storage = memoryStorage()
  const first = await w.guest({ storage })
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, first.guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  const reloaded = await w.guest({ storage })
  const settled = await drive(w.clock, reloaded.guest.settle())
  assert.ok(settled.outcome === "paired", JSON.stringify(settled))
  assert.equal(settled.device.state, "active")
  const { received } = await wire(w, reloaded.guest)
  assert.deepEqual(JSON.parse(received[0] as string), { ok: true })
})

test("revoked during a sign-in whose answer was lost: the key is dropped, a fresh code is needed", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  const pending = await guest.device()
  w.runner.revoked.add(pending!.id)
  const again = await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }))
  assert.deepEqual(again, { ok: false, reason: "refused", words: "this phone was signed out" })
  assert.equal((await storage.devices(origin)).length, 0)
})

test("`known-key`: the first sign-in finished meanwhile, so hello signs it in", async () => {
  const w = world()
  const { guest } = await w.guest()
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  // The runner answers hello `unknown` once (the sign-in hadn't landed when it looked), then the
  // redeem with the same key meets `known-key`.
  const device = w.runner.bootstrap.device
  let first = true
  w.runner.bootstrap.device = (id) => {
    if (first) {
      first = false
      return { refused: "unknown" }
    }
    return device(id)
  }
  const result = await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }))
  assert.ok(result.ok)
})

test("a refused code drops the pending key; the next code gets a fresh key", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  const r = await drive(w.clock, guest.signIn({ code: "nope", name: "phone" }))
  assert.deepEqual(r, { ok: false, reason: "code" })
  assert.equal((await storage.devices(origin)).length, 0)
  const d = await pair(w, guest)
  assert.equal(d.state, "active")
})

test("rotation: a fresh code while a pending key for an unspent code exists makes a fresh key", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  w.runner.codes.add("old")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "old", name: "phone" }).catch(() => null))
  const stale = await guest.device()
  w.runner.codes.add("new")
  const r = await drive(w.clock, guest.signIn({ code: "new", name: "phone" }))
  // The stale key's row exists on the runner (its sign-in finished), so the fresh one is new.
  assert.ok(r.ok)
  assert.notEqual(r.device.id, stale?.id)
  assert.deepEqual((await storage.devices(origin)).map((d) => d.id), [r.device.id])
})

test("replaces: signing in again retires the device this browser held, on both ends", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  const first = await pair(w, guest)
  const old = await wire(w, guest)
  const second = await pair(w, guest)
  assert.notEqual(first.id, second.id)
  assert.equal(w.runner.devices.has(first.id), false, "the runner retired the old row")
  assert.equal((await drive(w.clock, old.c.ended)).code, 4002, "and closed its connections")
  assert.deepEqual((await storage.devices(origin)).map((d) => d.id), [second.id])
})

test("pins: a pinned slot refuses a different host key; a new slot's candidate pins only after a handshake", async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  await pair(w, guest)
  const other = generateHostKey()
  await assert.rejects(
    openGuest({ slot, origin, hostKey: other.publicKey, storage, clock: w.clock, webSocket: w.relay.guestSocket }),
    (e: unknown) => e instanceof LinkError && e.kind === "pin-mismatch",
  )
  const fromPin = await openGuest({ slot, origin, storage, clock: w.clock, webSocket: w.relay.guestSocket })
  assert.equal(fromPin.pinned, true)
  await assert.rejects(openGuest({ slot: "aaaaaaaaaaaaaaaaaaaaaaaaaa", origin, storage }), (e: unknown) => e instanceof LinkError && e.kind === "unpaired")
  await assert.rejects(openGuest({ slot, origin, hostKey: "not base64url!", storage: memoryStorage() }), (e: unknown) => e instanceof LinkError && e.kind === "bad-link")
})

test("an old QR code with the wrong key: the knock fails (4002) and no pin is written", async () => {
  const w = world()
  const wrong = generateHostKey()
  const { guest } = await w.guest({ hostKey: wrong.publicKey })
  w.runner.codes.add("c")
  const r = await drive(w.clock, guest.signIn({ code: "c", name: "n" }).catch((e: unknown) => e))
  // The relay's refusal isn't the computer's word: this relay's computer doesn't hold the link's
  // key, which is never "unpaired" (security review 12-09, finding 4).
  assert.equal((r as LinkError).ending?.advice, "not-this-relay")
  assert.equal(guest.pinned, false)
})

test("a relay that lets a wrong key through: the Noise handshake fails and no pin is written", async () => {
  const w = world()
  const wrong = generateHostKey()
  w.relay.knock = b64u(knockOf(wrong.publicKey)) // a relay pairing on the wrong knock
  const { guest } = await w.guest({ hostKey: wrong.publicKey })
  w.runner.codes.add("c")
  const r = await drive(w.clock, guest.signIn({ code: "c", name: "n" }).catch((e: unknown) => e))
  assert.ok(r instanceof LinkError && r.kind === "handshake", String(r))
  assert.equal(guest.pinned, false)
  assert.equal(w.runner.devices.size, 0, "no code was spent")
})

test("M2: after `known-key`, a hello that loses its connection keeps the pending key for settle()", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  const pending = await guest.device()
  // The first hello says `unknown` (not landed yet), the redeem meets `known-key`, and the second
  // hello's connection is lost before its answer.
  const device = w.runner.bootstrap.device
  let calls = 0
  w.runner.bootstrap.device = (id) => {
    calls++
    if (calls === 1) return { refused: "unknown" }
    if (calls === 2) {
      w.relay.pairs.at(-1)?.vanish()
      return new Promise(() => {}) as never
    }
    return device(id)
  }
  const lost = await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch((e: unknown) => e), 200_000)
  assert.ok(lost instanceof LinkError && lost.kind === "ended", String(lost))
  assert.deepEqual((await storage.devices(origin)).map((d) => d.id), [pending!.id], "the key the computer holds is kept")
  const settled = await drive(w.clock, guest.settle())
  assert.ok(settled.outcome === "paired", JSON.stringify(settled))
  assert.deepEqual([settled.device.state, settled.device.id], ["active", pending!.id])
})

test("M4: bootstrap connections close when their call finishes", async () => {
  const w = world()
  const { guest } = await w.guest()
  await pair(w, guest)
  await w.clock.advance(200)
  assert.equal(w.host.count.bootstrap, 0, "after signIn")
  await drive(w.clock, guest.fetchBuild())
  await w.clock.advance(200)
  assert.equal(w.host.count.bootstrap, 0, "after fetchBuild")
  const session = await drive(w.clock, guest.bootstrap())
  await w.clock.advance(200)
  assert.equal(w.host.count.bootstrap, 1, "bootstrap() hands its session to the caller")
  session.close()
  await w.clock.advance(200)
  assert.equal(w.host.count.bootstrap, 0)
})

test("M3: a replaces naming a revoked device spends nothing; the guest signs in without it", async () => {
  const w = world()
  const { guest, storage } = await w.guest()
  const first = await pair(w, guest)
  w.runner.revoked.add(first.id)
  w.runner.codes.add("again")
  const r = await drive(w.clock, guest.signIn({ code: "again", name: "phone" }))
  assert.ok(r.ok, JSON.stringify(r))
  assert.deepEqual(w.runner.spent.filter((c) => c === "again"), ["again"], "the code was spent once")
  assert.deepEqual((await storage.devices(origin)).map((d) => d.id), [r.device.id], "the stale key is gone")
})

test("M3: the runner's own replaces refusal comes before the code: bad-proof, nothing spent, then a clean sign-in", async () => {
  const w = world()
  const { guest } = await w.guest()
  const first = await pair(w, guest)
  w.runner.unreplaceable.add(first.id)
  w.runner.codes.add("again")
  const r = await drive(w.clock, guest.signIn({ code: "again", name: "phone" }))
  assert.ok(r.ok, JSON.stringify(r))
  assert.deepEqual(w.runner.spent.filter((c) => c === "again"), ["again"])
  assert.ok(w.runner.devices.has(first.id), "the unreplaceable row stays on the computer")
})

test("storage that fails, on a write or a read, is LinkError `storage` from signIn and forget", async () => {
  const w = world()
  const broken = memoryStorage()
  broken.putDevice = () => Promise.reject(new DOMException("quota", "QuotaExceededError"))
  const { guest } = await w.guest({ storage: broken })
  w.runner.codes.add("c")
  const write = await drive(w.clock, guest.signIn({ code: "c", name: "n" }).catch((e: unknown) => e))
  assert.ok(write instanceof LinkError && write.kind === "storage", String(write))
  assert.equal(w.runner.codes.has("c"), true, "nothing was sent: no code spent")

  const storage = memoryStorage()
  const paired = await w.guest({ storage })
  await pair(w, paired.guest)
  storage.deletePin = () => {
    throw new Error("IndexedDB went away")
  }
  const forgot = await paired.guest.forget().catch((e: unknown) => e)
  assert.ok(forgot instanceof LinkError && forgot.kind === "storage", String(forgot))
})

test("a pending device that can't reach its computer: connect throws `ended` with why, and the key is kept", async () => {
  const w = world()
  const { guest } = await w.guest()
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  const pending = await guest.device()
  assert.equal(pending?.state, "pending")
  // The computer was rebound to a new key: the relay refuses this one's knock with 4002.
  w.relay.knock = b64u(knockOf(generateHostKey().publicKey))
  const r = await drive(w.clock, guest.connect().catch((e: unknown) => e))
  assert.ok(r instanceof LinkError && r.kind === "ended", String(r))
  assert.deepEqual([r.ending?.code, r.ending?.advice], [4002, "not-this-relay"])
  assert.deepEqual(await guest.device(), pending, "the pending key is kept for a later settle")
  const settled = await drive(w.clock, guest.settle())
  assert.ok(settled.outcome === "pending", "settle() still says: not settled")
  assert.deepEqual([settled.ending.code, settled.ending.advice], [4002, "not-this-relay"])
})

/** A guest whose sign-in finished on the computer but never heard so: its key is pending. */
const lostAnswer = async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  const pending = await guest.device()
  assert.equal(pending?.state, "pending")
  return { w, guest, storage, pending: pending! }
}

test("settle(): the computer signed the pending phone out meanwhile: `rejected`, and the key is dropped", async () => {
  const { w, guest, storage, pending } = await lostAnswer()
  w.runner.revoked.add(pending.id)
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "rejected", reason: "refused" }, "the computer's words aren't passed on")
  assert.equal((await storage.devices(origin)).length, 0)
  assert.equal(guest.pinned, true, "the pin stays")
})

test("settle(): a pending key the computer never got is `rejected` too, as `unknown`", async () => {
  const { w, guest, storage, pending } = await lostAnswer()
  w.runner.devices.delete(pending.id)
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "rejected", reason: "unknown" })
  assert.equal((await storage.devices(origin)).length, 0)
})

test("settle(): a key the computer can't check is `rejected` as `bad-proof`", async () => {
  const { w, guest, storage, pending } = await lostAnswer()
  // The computer holds another key under this id, so the proof doesn't check out.
  const other = world()
  await pair(other, (await other.guest()).guest)
  w.runner.devices.set(pending.id, { publicKey: [...other.runner.devices.values()][0]!.publicKey, name: "phone" })
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "rejected", reason: "bad-proof" })
  assert.equal((await storage.devices(origin)).length, 0)
})

test("settle(): a computer that fails while looking the key up says nothing of it: `error`, the key is kept, and the next try pairs", async () => {
  const { w, guest, storage, pending } = await lostAnswer()
  const device = w.runner.bootstrap.device
  let failed = false
  w.runner.bootstrap.device = (id) => {
    if (failed) return device(id)
    failed = true
    throw new Error("the store is busy")
  }
  // The host answers `{refused: "error"}`: not one of its three answers about a key.
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "error", kind: "protocol" })
  assert.equal(failed, true)
  assert.deepEqual((await storage.devices(origin)).map((each) => [each.id, each.state]), [[pending.id, "pending"]], "the computer still holds this key: dropping it would orphan the device")
  const settled = await drive(w.clock, guest.settle())
  assert.equal(settled.outcome === "paired" && settled.device.id, pending.id)
})

test("settle(): a pending key beside an active one is asked about: a pairing again whose answer was lost replaced the old key on the computer", async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  const old = await pair(w, guest)
  w.runner.codes.add("again")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "again", name: "phone" }).catch(() => null))
  assert.deepEqual([...w.runner.devices.keys()].includes(old.id), false, "the computer replaced the old key")
  assert.deepEqual((await storage.devices(origin)).map((each) => each.state).sort(), ["active", "pending"])
  const settled = await drive(w.clock, guest.settle())
  assert.equal(settled.outcome, "paired")
  const now = settled.outcome === "paired" ? settled.device : null
  assert.notEqual(now?.id, old.id, "not the key the computer no longer knows")
  assert.deepEqual([...w.runner.devices.keys()], [now?.id])
  assert.deepEqual((await storage.devices(origin)).map((each) => [each.id, each.state]), [[now?.id, "active"]])
})

test("settle(): a pairing again that never reached the computer leaves the phone paired as it was", async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  const old = await pair(w, guest)
  w.runner.codes.add("again")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "again", name: "phone" }).catch(() => null))
  // As if the sign-in had been lost on its way there: the computer holds the old key only.
  const mine = (await storage.devices(origin)).find((each) => each.state === "active")!
  w.runner.devices.clear()
  w.runner.devices.set(old.id, { publicKey: mine.publicKey, name: "phone" })
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "paired", device: old })
  assert.deepEqual((await storage.devices(origin)).map((each) => [each.id, each.state]), [[old.id, "active"]], "the pending key is dropped")
  await drive(w.clock, guest.bootstrap()).then((session) => session.close())
})

test("a computer that fails part-way through a sign-in may have registered the key: it stays pending, and the same code again finds it", async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  w.runner.codes.add("c")
  const signIn = w.runner.bootstrap.signIn
  w.runner.bootstrap.signIn = async (request) => {
    await signIn(request)
    w.runner.bootstrap.signIn = signIn
    throw new Error("failed after it was written")
  }
  const error = await drive(w.clock, guest.signIn({ code: "c", name: "phone" }).catch((each: unknown) => each))
  assert.equal(error instanceof LinkError && error.kind, "protocol")
  assert.equal(w.runner.codes.has("c"), false, "the code was spent")
  const [kept] = await storage.devices(origin)
  assert.equal(kept?.state, "pending", "so the key isn't dropped")
  assert.equal(w.runner.devices.has(kept!.id), true)
  const again = await drive(w.clock, guest.signIn({ code: "c", name: "phone" }))
  assert.equal(again.ok && again.device.id, kept!.id)
})

test("a key that can't be kept after the pin was written closes its connection: the code isn't spent", async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  w.runner.codes.add("c")
  const put = storage.putDevice
  storage.putDevice = () => Promise.reject(new Error("quota"))
  const error = await drive(w.clock, guest.signIn({ code: "c", name: "phone" }).catch((each: unknown) => each))
  assert.equal(error instanceof LinkError && error.kind, "storage")
  await w.clock.advance(200)
  assert.equal(w.host.count.bootstrap, 0, "no connection is left open")
  assert.equal(w.runner.codes.has("c"), true)
  assert.equal(w.runner.devices.size, 0)
  storage.putDevice = put
  assert.equal((await drive(w.clock, guest.signIn({ code: "c", name: "phone" }))).ok, true)
})

test("settle(): a connection lost before the computer's answer is `pending`; the next try pairs with the same device id", async () => {
  const { w, guest, storage, pending } = await lostAnswer()
  const device = w.runner.bootstrap.device
  let first = true
  w.runner.bootstrap.device = (id) => {
    if (!first) return device(id)
    first = false
    w.relay.pairs.at(-1)?.vanish()
    return new Promise(() => {}) as never
  }
  const dropped = await drive(w.clock, guest.settle(), 200_000)
  assert.equal(dropped.outcome, "pending", JSON.stringify(dropped))
  assert.deepEqual((await storage.devices(origin)).map((d) => [d.id, d.state]), [[pending.id, "pending"]], "the key is kept as it was")
  const again = await drive(w.clock, guest.settle())
  assert.ok(again.outcome === "paired", JSON.stringify(again))
  assert.deepEqual([again.device.id, again.device.state], [pending.id, "active"])
  assert.deepEqual([...w.runner.devices.keys()], [pending.id], "one device on the computer, the original")
})

test("settle(): with no device here it's `error` (`unpaired`); with one already active it's `paired`", async () => {
  const w = world()
  const { guest } = await w.guest()
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "error", kind: "unpaired" })
  const device = await pair(w, guest)
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "paired", device })
})

test("settle(): a store that fails is `error` (`storage`), and so is an abort (`aborted`): neither is thrown, and the key is kept", async () => {
  const { w, guest, storage, pending } = await lostAnswer()
  const aborter = new AbortController()
  aborter.abort()
  assert.deepEqual(await drive(w.clock, guest.settle({ signal: aborter.signal })), { outcome: "error", kind: "aborted" })
  const devices = storage.devices
  storage.devices = () => Promise.reject(new DOMException("gone", "InvalidStateError"))
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "error", kind: "storage" })
  storage.devices = devices
  assert.deepEqual((await storage.devices(origin)).map((d) => d.id), [pending.id])
  // A promotion that can't be written: the computer said yes, and the next try hears it again.
  const put = storage.putDevice
  storage.putDevice = () => Promise.reject(new DOMException("quota", "QuotaExceededError"))
  assert.deepEqual(await drive(w.clock, guest.settle()), { outcome: "error", kind: "storage" })
  storage.putDevice = put
  assert.equal((await drive(w.clock, guest.settle())).outcome, "paired")
})

test("a pin that can't be written stops the sign-in before the code is spent, and keeps no key", async () => {
  const w = world()
  const storage = memoryStorage()
  const setPin = storage.setPin
  storage.setPin = () => Promise.reject(new DOMException("quota", "QuotaExceededError"))
  const { guest } = await w.guest({ storage })
  w.runner.codes.add("c")
  const stopped = await drive(w.clock, guest.signIn({ code: "c", name: "phone" }).catch((e: unknown) => e))
  assert.ok(stopped instanceof LinkError && stopped.kind === "storage", String(stopped))
  assert.equal(w.runner.codes.has("c"), true, "the code is still good")
  assert.deepEqual(w.runner.spent, [])
  assert.equal(w.runner.devices.size, 0, "the computer registered nothing")
  assert.equal(guest.pinned, false)
  assert.deepEqual(await stored({ slot, origin, storage }), { pinned: false, device: null }, "no key is left pending without a pin")
  await w.clock.advance(200)
  assert.equal(w.host.count.bootstrap, 0, "and the connection was closed")
  // With the store working again, the same code pairs.
  storage.setPin = setPin
  const result = await drive(w.clock, guest.signIn({ code: "c", name: "phone" }))
  assert.ok(result.ok, JSON.stringify(result))
  assert.equal(guest.pinned, true)
  assert.deepEqual(w.runner.spent, ["c"])
})

test("a sign-in that never reaches the computer keeps no key: with no pin there's nothing to settle", async () => {
  const w = world()
  // A link whose key isn't this computer's: the relay refuses the knock.
  const storage = memoryStorage()
  const wrong = await w.guest({ storage, hostKey: generateHostKey().publicKey })
  w.runner.codes.add("c")
  await drive(w.clock, wrong.guest.signIn({ code: "c", name: "phone" }).catch(() => null))
  assert.deepEqual(await stored({ slot, origin, storage }), { pinned: false, device: null })
  // The right link, but the computer is away, and the person gives up waiting.
  const { guest } = await w.guest({ storage })
  w.relay.hostLive = false
  const aborter = new AbortController()
  const states: string[] = []
  const waiting = guest.signIn({ code: "c", name: "phone", signal: aborter.signal, onState: (state) => states.push(state) }).catch((e: unknown) => e)
  await w.clock.advance(500)
  assert.deepEqual(states, ["connecting", "waiting"])
  aborter.abort()
  const gaveUp = await drive(w.clock, waiting)
  assert.ok(gaveUp instanceof LinkError, String(gaveUp))
  assert.deepEqual(await stored({ slot, origin, storage }), { pinned: false, device: null })
  assert.equal(w.runner.codes.has("c"), true)
})

test("the pin is written before the code is spent: the computer sees the sign-in only once it's kept", async () => {
  const w = world()
  const storage = memoryStorage()
  const { guest } = await w.guest({ storage })
  w.runner.codes.add("c")
  const signIn = w.runner.bootstrap.signIn
  let pinnedWhenAsked: boolean | undefined
  w.runner.bootstrap.signIn = async (request) => {
    pinnedWhenAsked = (await storage.getPin(slot)) !== undefined
    return signIn(request)
  }
  // And the key is kept only once the pin is: a key never sits in the store without one.
  const putDevice = storage.putDevice
  const pinnedWhenKept: boolean[] = []
  storage.putDevice = async (record) => {
    pinnedWhenKept.push((await storage.getPin(slot)) !== undefined)
    return putDevice(record)
  }
  const result = await drive(w.clock, guest.signIn({ code: "c", name: "phone" }))
  assert.ok(result.ok)
  assert.equal(pinnedWhenAsked, true)
  assert.deepEqual(pinnedWhenKept, [true, true], "the pending key, then its promotion")
})

test("stored(): what a slot holds, read without a guest; a store that can't be read is `storage`, not `nothing`", async () => {
  const w = world()
  const storage = memoryStorage()
  assert.deepEqual(await stored({ slot, origin, storage }), { pinned: false, device: null })
  const { guest } = await w.guest({ storage })
  w.runner.codes.add("c1")
  w.runner.loseNextAnswer = true
  await drive(w.clock, guest.signIn({ code: "c1", name: "phone" }).catch(() => null))
  const pending = await stored({ slot, origin, storage })
  assert.deepEqual([pending.pinned, pending.device?.state], [true, "pending"])
  await drive(w.clock, guest.settle())
  const active = await stored({ slot, origin, storage })
  assert.deepEqual([active.pinned, active.device?.state], [true, "active"])
  assert.deepEqual(await stored({ slot: "aaaaaaaaaaaaaaaaaaaaaaaaaa", origin, storage }), { pinned: false, device: active.device }, "another slot has no pin")
  storage.getPin = () => Promise.reject(new DOMException("gone", "InvalidStateError"))
  await assert.rejects(stored({ slot, origin, storage }), (e: unknown) => e instanceof LinkError && e.kind === "storage")
  await assert.rejects(stored({ slot, origin: "not an origin", storage }), (e: unknown) => e instanceof LinkError && e.kind === "bad-link")
  await assert.rejects(stored({ slot, storage }), (e: unknown) => e instanceof LinkError && e.kind === "bad-link", "outside a window, with no origin given")
})
