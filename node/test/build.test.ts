// SPDX-License-Identifier: AGPL-3.0-or-later
// The Node build's own checks (design §8): the bufferedAmount close, settings taking effect on
// restart, and requests Node's own parser lets through. The contract suite covers everything else
// (RELAY_TARGET=node).
import assert from "node:assert/strict";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { computer, DOMAIN, get, Host, hostName, pair, SECRET, startRelay, type Relay } from "../../contract-tests/src/harness.ts";

/** One raw HTTP/1.1 request; the status line and the reason header of the answer. */
function raw(relay: Relay, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(relay.port, "127.0.0.1", () => s.write(request));
    let out = "";
    s.on("data", (d: Buffer) => (out += d.toString("latin1")));
    s.on("end", () => {
      const status = out.split("\r\n")[0] ?? "";
      const reason = /\r\nnovadeck-tunnel-reason: ([^\r]*)/i.exec(out)?.[1] ?? "";
      resolve(`${status} | ${reason}`);
    });
    s.on("error", reject);
  });
}

const FAST = { TEST_TIMESCALE: "10", IP_RATE: "1000000" };
const KiB = 1024;
const MiB = 1024 * KiB;

describe("node build", () => {
  let relay: Relay;
  // A high pair rate, so 80 MiB in a few seconds stays under it.
  before(async () => (relay = await startRelay({ ...FAST, MODE: "owner", DOMAIN, ADMIT_SECRET: SECRET, RATE: String(64 * MiB) })));
  after(() => relay.stop());

  it("closes a pair when the receiver's bufferedAmount passes the cap, even with receipts that lie", async () => {
    const c = computer();
    const host = new Host(relay, c, { secret: SECRET });
    await host.opened;
    const { guest, data } = await pair(relay, host, c);
    // The guest stops reading its TCP socket, but receipts arrive as if it read everything:
    // the host-side test sends them on the guest's behalf, from what it sent.
    (guest.ws as unknown as { _socket: { pause(): void } })._socket.pause();
    const chunk = Buffer.alloc(65535, 3);
    // A data-side pong is ordered after the preceding frames at the relay.
    // Local writes completing (or sleeping) cannot order an ack on the other socket.
    const closed = data.closed.then(() => null);
    const marker = Buffer.of(1);
    for (let sent = 0; sent < 80 * MiB;) {
      for (let i = 0; i < 4; i++) {
        data.send(chunk);
        sent += chunk.length;
      }
      data.send("ping");
      const reply = await Promise.race([data.next(), closed]);
      if (reply === null) break;
      assert.equal(reply, "pong");
      guest.send("ack " + sent);
      // Wait until the receipt has been processed before sending another batch.
      // This keeps unacked bytes below the cap, isolating the bufferedAmount check.
      guest.send(marker);
      assert.deepEqual(await Promise.race([data.next(), closed]), marker);
    }
    const result = await data.closedWithin(5000);
    assert.equal(result.code, 4006);
    assert.match(result.reason, /^backlog retry=\d+$/);
    host.close();
  });

  it("a changed secret takes effect on restart", async () => {
    const c = computer();
    await relay.restart({ ...FAST, MODE: "owner", DOMAIN, ADMIT_SECRET: SECRET + "-new" });
    const r = await new Host(relay, c, { secret: SECRET }).refused;
    assert.equal(`${r.status} ${r.reason}`, "401 secret");
    const h = new Host(relay, c, { secret: SECRET + "-new" });
    await h.opened;
    h.close();
  });

  it("drain takes effect on restart", async () => {
    const c = computer();
    await relay.restart({ ...FAST, MODE: "owner", DOMAIN, ADMIT_SECRET: SECRET, DRAIN: "1" });
    const h = new Host(relay, c, { secret: SECRET });
    await h.opened;
    assert.deepEqual(await h.closedWithin(), { code: 4007, reason: "drained" });
  });

  it("answers 400 malformed to a target the URL parser refuses, and stays up", async () => {
    const c = computer();
    await relay.restart({ ...FAST, MODE: "owner", DOMAIN, ADMIT_SECRET: SECRET });
    const host = `Host: ${hostName(c)}\r\n`;
    const upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    for (const target of ["http://[", "//[", "http://a:99999/r1/host"]) {
      assert.equal(await raw(relay, `GET ${target} HTTP/1.1\r\n${host}Connection: close\r\n\r\n`), "HTTP/1.1 400 Bad Request | malformed", target);
      assert.equal(await raw(relay, `GET ${target} HTTP/1.1\r\n${host}${upgrade}\r\n`), "HTTP/1.1 400 Bad Request | malformed", `${target} (upgrade)`);
    }
    assert.equal((await get(relay, hostName(c), "/version")).status, 200);
    const h = new Host(relay, c, { secret: SECRET });
    await h.opened;
    h.close();
  });

  it("HSTS=1 without TRUST_PROXY sends no Strict-Transport-Security: Node serves no TLS itself", async () => {
    const c = computer();
    await relay.restart({ ...FAST, MODE: "owner", DOMAIN, ADMIT_SECRET: SECRET, HSTS: "1" });
    for (const path of ["/", "/version", "/r1/state", "/r1/host"]) {
      assert.equal((await get(relay, hostName(c), path)).headers.get("strict-transport-security"), null, path);
    }
  });
});
