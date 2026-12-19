// SPDX-License-Identifier: GPL-3.0-or-later
// The peer role, on plain Node: no page, no IndexedDB (node-page.ts isn't imported).
import assert from "node:assert/strict"
import { test } from "node:test"

import { b64u } from "../src/bytes.ts"
import { generateHostKey, knockOf } from "../src/host/index.ts"
import { checkPeer, LinkError, openPeer, type PeerOptions } from "../src/peer/index.ts"
import { ClockView, FakeSocket } from "./sim.ts"
import { drive, origin, slot, world, type World } from "./fixture.ts"

const join = (w: World, options: Partial<PeerOptions> = {}) => {
  const view = new ClockView(w.clock)
  return openPeer({
    slot,
    origin,
    hostKey: w.hostPublicKey,
    clock: view,
    pace: w.relay.limits,
    webSocket: (url) => {
      const socket = w.relay.guestSocket(url)
      socket.view = view
      return socket
    },
    ...options,
  })
}

const admit = async (w: World, options: Partial<PeerOptions> = {}, credential = w.runner.credential) => {
  const peer = await drive(w.clock, join(w, options))
  const received: unknown[] = []
  peer.channel.listen((data) => received.push(data))
  peer.channel.send(JSON.stringify({ token: credential, peer: peer.proof }))
  await w.clock.advance(1000)
  return { peer, received }
}

const refusal = (kind: string) => (error: unknown) => error instanceof LinkError && error.kind === kind

test("a peer is admitted by its credential, and stays through the host's checks", async () => {
  assert.equal("indexedDB" in globalThis, false)
  const w = world()
  const { peer, received } = await admit(w, { hostKey: b64u(w.hostPublicKey) })
  assert.deepEqual(received, ['{"ok":true}'])
  // Long enough for several of the host's nonces, each answered with this connection's key.
  for (let minute = 0; minute < 15; minute++) await w.clock.advance(60_000)
  assert.equal(peer.channel.open, true)
  peer.channel.send("still here")
  await w.clock.advance(1000)
  assert.equal(received.at(-1), "still here")
  assert.equal(w.host.count.wire, 1)
  peer.channel.close()
  assert.equal((await drive(w.clock, peer.ended)).advice, "closed")
  await w.clock.advance(1000)
  assert.equal(w.host.count.wire, 0)
})

test("each connection has a key of its own, so one computer may hold more than four", async () => {
  const w = world()
  const peers = []
  for (let n = 0; n < 6; n++) peers.push((await admit(w)).peer)
  assert.equal(new Set(peers.map(({ proof }) => proof.split(".")[1])).size, 6)
  assert.ok(peers.every(({ channel }) => channel.open))
})

test("a peer with no credential the runner knows isn't bound, and the host ends it", async () => {
  const w = world()
  const { peer, received } = await admit(w, {}, "another")
  assert.deepEqual(received, ['{"refused":"unknown"}'])
  assert.equal((await drive(w.clock, peer.ended)).code, 4008)
})

test("a proof holds for its own connection alone", async () => {
  const w = world()
  const one = await admit(w)
  const two = await admit(w)
  const [first, second] = w.runner.wireConnections.map(({ connection }) => connection.handshakeHash)
  assert.ok(checkPeer(one.peer.proof, first!))
  assert.equal(checkPeer(one.peer.proof, second!), null)
  assert.ok(checkPeer(two.peer.proof, second!))
  const [, key, signature] = one.peer.proof.split(".")
  for (const bad of ["", "p1", `k1.${key}.${signature}`, `p1.${key}`, `p1.${key}.${signature}.x`, `p1.${key}.AAAA`, `p1.${two.peer.proof.split(".")[1]}.${signature}`])
    assert.equal(checkPeer(bad, first!), null, bad)
  // Nor is it a phone's token.
  assert.equal(w.runner.wireConnections[0]!.connection.checkToken(one.peer.proof, () => undefined), null)
})

test("a relay that pairs a peer with another host gets it nothing", async () => {
  const w = world()
  const expected = generateHostKey().publicKey
  // It answers for the host the peer asked for, and splices it to this one.
  w.relay.knock = b64u(knockOf(expected))
  await assert.rejects(drive(w.clock, join(w, { hostKey: expected })), refusal("handshake"))
  assert.equal(w.runner.wireConnections.length, 0)
})

test("a key or an origin that is none is refused before any socket", async () => {
  const w = world()
  const webSocket = () => assert.fail("dialled")
  await assert.rejects(join(w, { hostKey: "short", webSocket }), refusal("bad-link"))
  await assert.rejects(join(w, { hostKey: new Uint8Array(32), webSocket }), refusal("bad-link"))
  await assert.rejects(join(w, { origin: "https://relay.example/path", webSocket }), refusal("bad-link"))
})

test("aborting ends the attempt, and leaves a connection that is up", async () => {
  const w = world()
  await assert.rejects(join(w, { signal: AbortSignal.abort() }), refusal("aborted"))
  const attempt = new AbortController()
  const waiting = join(w, { signal: attempt.signal })
  attempt.abort()
  await assert.rejects(drive(w.clock, waiting), refusal("aborted"))
  const later = new AbortController()
  const { peer } = await admit(w, { signal: later.signal })
  later.abort()
  await w.clock.advance(1000)
  assert.equal(peer.channel.open, true)
})

test("a peer is no phone: no pins, not held by a fence, and up when every phone is closed", async () => {
  const asked: string[] = []
  const w = world({
    pool: {
      runnerId: "00000000-0000-4000-8000-000000000001",
      pins: (device) => {
        asked.push(device)
        throw new Error("unknown device")
      },
    },
  })
  const before = await admit(w)
  w.host.fencePins()
  const during = await admit(w)
  assert.deepEqual(during.received, ['{"ok":true}'])
  w.host.resumePins()
  w.host.refreshPins()
  w.host.closeDevices()
  await w.clock.advance(1000)
  assert.deepEqual([before.peer.channel.open, during.peer.channel.open], [true, true])
  assert.deepEqual(asked, [])
  w.host.closeAll()
  await w.clock.advance(1000)
  assert.deepEqual([before.peer.channel.open, during.peer.channel.open], [false, false])
})

test("a host that can't keep up ends the connection once too much waits for it", async () => {
  const w = world()
  const { peer } = await admit(w, { maxSend: 3 * 1024 * 1024 })
  // The window lets 1 MiB out at most; the rest waits here.
  let sent = 0
  while (peer.channel.open && sent < 100) {
    peer.channel.send(new Uint8Array(256 * 1024))
    sent++
  }
  assert.ok(sent > 12 && sent <= 17, String(sent))
  assert.deepEqual(await drive(w.clock, peer.ended).then(({ code, reason }) => [code, reason]), [4006, "budget"])
})

test("a message over the host's limit ends the connection here, unsent", async () => {
  const w = world()
  const { peer, received } = await admit(w)
  peer.channel.send(new Uint8Array(256 * 1024))
  await w.clock.advance(1000)
  assert.deepEqual(received.at(-1), JSON.stringify({ got: 256 * 1024 }))
  peer.channel.send(new Uint8Array(256 * 1024 + 1))
  assert.equal(peer.channel.open, false)
  assert.equal((await drive(w.clock, peer.ended)).reason, "size")
})

test("a relay that never joins the two is given up on", async () => {
  const w = world()
  // It never opens the socket.
  const dead = new FakeSocket("wss://relay")
  await assert.rejects(drive(w.clock, join(w, { webSocket: () => dead })), (error: LinkError) => error.ending?.advice === "backoff")
  assert.equal(dead.readyState, 3)
  // It says the host is away, and to wait.
  w.relay.hostLive = false
  await assert.rejects(drive(w.clock, join(w)), (error: LinkError) => error.ending?.advice === "offline")
  // It joins the two in its own words, which name another host.
  w.relay.hostLive = true
  const text = (socket: FakeSocket) => {
    const deliver = socket.deliver.bind(socket)
    socket.deliver = (data) => deliver(typeof data === "string" && data.startsWith("ready") ? "ready host=another" : data)
    return socket
  }
  await assert.rejects(drive(w.clock, join(w, { webSocket: (url) => text(w.relay.guestSocket(url)) })), refusal("protocol"))
})

test("limits too tight for a message are refused before any socket", async () => {
  const w = world()
  const webSocket = () => assert.fail("dialled")
  await assert.rejects(join(w, { pace: { rate: 50, burst: 100 }, webSocket }), (error: LinkError) => error.ending?.advice === "not-this-relay")
})

test("a host that speaks only the first version is refused", async () => {
  const w = world({ pool: false })
  await assert.rejects(drive(w.clock, join(w)), (error: LinkError) => error.ending?.advice === "update-host")
  assert.equal(w.runner.wireConnections.length, 0)
})

test("aborting once the relay has joined the two still ends the attempt", async () => {
  const w = world()
  const attempt = new AbortController()
  const waiting = join(w, { signal: attempt.signal })
  const refused = assert.rejects(waiting, refusal("aborted"))
  for (let ms = 0; ms < 100 && w.relay.pairs.length === 0; ms++) await w.clock.advance(1)
  assert.equal(w.relay.pairs.length, 1)
  attempt.abort()
  await refused
  await w.clock.advance(1000)
  assert.equal(w.host.count.wire, 0)
})

test("a connection that goes quiet ends, so the peer joins again", async () => {
  const w = world()
  const { peer } = await admit(w)
  w.relay.pairs[0]!.down.blackholed = true
  w.relay.pairs[0]!.up.blackholed = true
  await w.clock.advance(60_000)
  assert.equal(peer.channel.open, false)
  assert.deepEqual(await peer.ended.then(({ reason, advice }) => [reason, advice]), ["heartbeat", "reconnect"])
})

test("a peer still joining when phones are closed is told to come back", async () => {
  const w = world()
  const peer = await drive(w.clock, join(w))
  await w.clock.advance(100)
  w.host.closeDevices()
  assert.equal((await drive(w.clock, peer.ended)).advice, "reconnect")
})

test("a relay's endless answer is cut off", async () => {
  const w = world()
  const { fetch } = globalThis
  let pulled = 0
  globalThis.fetch = async () =>
    new Response(new ReadableStream({ pull: (stream) => { pulled++; stream.enqueue(new Uint8Array(16 * 1024).fill(32)) } }))
  try {
    await assert.rejects(join(w, { pace: undefined }), refusal("discovery"))
  } finally {
    globalThis.fetch = fetch
  }
  assert.ok(pulled < 10, String(pulled))
})
