// SPDX-License-Identifier: AGPL-3.0-or-later
// The Node build holds a slot object only while something uses it: a request it refuses, on a slot
// nobody else uses, leaves nothing behind (security review 12-09, row 3).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { loaderStub } from "@novadeck-link/relay";
import { computer, dial, DOMAIN, Host, hostName, pair, sleep, type Relay } from "../../contract-tests/src/harness.ts";
import { startRelay, type RunningRelay } from "../src/server.ts";

const FAST = { TEST_TIMESCALE: "10", IP_RATE: "1000000" };

async function start(env: Record<string, string>): Promise<{ running: RunningRelay; relay: Relay }> {
  const stateDir = mkdtempSync(join(tmpdir(), "relay-state-"));
  const started = await startRelay({ env, loader: loaderStub, port: 0, stateDir });
  const running: RunningRelay = { ...started, close: () => started.close().finally(() => rmSync(stateDir, { recursive: true, force: true })) };
  const relay: Relay = { port: running.port, env, stop: () => running.close(), restart: async () => assert.fail("not here") };
  return { running, relay };
}

/** Until the relay holds no slot object, or 2 s. */
async function slotsSettle(running: RunningRelay): Promise<number> {
  for (let i = 0; i < 100 && running.slots() > 0; i++) await sleep(20);
  return running.slots();
}

describe("node build: slot objects", () => {
  const relays: RunningRelay[] = [];
  after(async () => {
    for (const r of relays) await r.close();
  });

  it("a refused claim on a fresh slot leaves no slot object", async () => {
    const { running, relay } = await start({ ...FAST, MODE: "open", DOMAIN });
    relays.push(running);
    for (let i = 0; i < 20; i++) {
      const r = await dial(relay, hostName(computer()), i % 2 ? "x".repeat(43) : null).refused;
      assert.equal(`${r.status} ${r.reason}`, "404 reservation");
    }
    assert.equal(await slotsSettle(running), 0);
  });

  it("a host refused by NO_NEW_SLOTS leaves no slot object", async () => {
    const { running, relay } = await start({ ...FAST, MODE: "open", DOMAIN, NO_NEW_SLOTS: "1" });
    relays.push(running);
    for (let i = 0; i < 5; i++) {
      const r = await new Host(relay, computer()).refused;
      assert.equal(`${r.status} ${r.reason}`, "503 new-slots");
    }
    assert.equal(await slotsSettle(running), 0);
  });

  it("a slot in use keeps its object through a refusal; once idle, it stays while its nonces matter", async () => {
    const { running, relay } = await start({ ...FAST, MODE: "open", DOMAIN });
    relays.push(running);
    const c = computer();
    const minute = Math.floor(Date.now() / 60000);
    const nonce = randomBytes(16);
    const host = new Host(relay, c, { minute, nonce });
    await host.opened;
    const refused = await dial(relay, hostName(c), null).refused;
    assert.equal(`${refused.status} ${refused.reason}`, "404 reservation");
    // The host is still there, on the same object: a guest pairs with it.
    const { guest, data } = await pair(relay, host, c);
    assert.equal(running.slots(), 1);
    guest.close();
    data.close();
    host.close();
    await host.closed;
    // Nothing uses it now, but it remembers the host's nonce: the same header again is a replay.
    await sleep(100);
    assert.equal(running.slots(), 1);
    const again = await new Host(relay, c, { minute, nonce }).refused;
    assert.equal(`${again.status} ${again.reason}`, "409 replay");
  });
});
