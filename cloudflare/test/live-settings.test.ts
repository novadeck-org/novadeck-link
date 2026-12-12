// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings changed under live sockets (design §8, the Cloudflare build tests; PROTOCOL.md §1.11).
// On Cloudflare a deploy with new settings reaches a slot whose sockets live on: the object wakes
// as a new instance, with the new env, over the same hibernated sockets and their attachments.
// `wrangler dev` can't keep a socket across a restart, so this builds the same situation over a
// fake of the object's state: sockets placed by the real Slot under the old settings, then a fresh
// Slot with the new ones, woken by an event, as SlotObject does.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { readSettings, Slot, type Decision, type Platform, type RelaySocket } from "@novadeck-link/relay";

class FakeSocket implements RelaySocket {
  readonly tags: string[];
  private attachment: unknown;
  readonly sent: string[] = [];
  closedWith: { code: number; reason: string } | null = null;
  /** Cloudflare keeps listing a socket until its close completes: the relay's `gone` mark skips it. */
  finished = false;
  constructor(tags: string[], attachment: unknown) {
    this.tags = tags;
    this.attachment = structuredClone(attachment);
  }
  send(m: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closedWith) throw new Error("closed");
    if (typeof m === "string") this.sent.push(m);
  }
  close(code?: number, reason?: string): void {
    this.closedWith ??= { code: code ?? 1005, reason: reason ?? "" };
  }
  serializeAttachment(v: unknown): void {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
}

/** The object's state as Cloudflare keeps it across a deploy: sockets, attachments, storage, alarm. */
class FakeState implements Platform {
  readonly checkBuffered = false;
  clock = 1_800_000_000_000;
  readonly all: FakeSocket[] = [];
  private readonly storage = new Map<string, unknown>();
  private alarm: number | null = null;
  now(): number {
    return this.clock;
  }
  sockets(tag?: string): RelaySocket[] {
    return this.all.filter((s) => !s.finished && (tag === undefined || s.tags.includes(tag)));
  }
  /** Cloudflare answers the host's pings itself: it's always just pinged. */
  autoPing(): number | null {
    return this.clock;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async get<T>(key: string): Promise<T | undefined> {
    return this.storage.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.storage.set(key, value);
  }
  /** The close events Cloudflare delivers for sockets the relay closed. */
  async finishCloses(slot: Slot): Promise<void> {
    for (const s of this.all) {
      if (s.closedWith && !s.finished) {
        await slot.closed(s, s.closedWith.code, s.closedWith.reason);
        s.finished = true;
      }
    }
  }
  /** What SlotObject.fetch does with a decision. */
  accept(d: Decision): FakeSocket {
    if (d.kind !== "accept") throw new Error(`refused ${d.status} ${d.reason}`);
    const s = new FakeSocket(d.tags, d.attachment);
    this.all.push(s);
    d.after(s);
    return s;
  }
}

const OLD = "the secret before the deploy, 32+ bytes";
const NEW = "the secret after the deploy, also 32+ bytes";
const owner = (secret: string, extra: Record<string, string> = {}) => readSettings({ MODE: "owner", ADMIT_SECRET: secret, DOMAIN: "relay.example", ...extra });
const b64u = (b: Buffer) => b.toString("base64url");
const flush = () => new Promise((r) => setImmediate(r));

/** A slot under the old settings: a host, a spliced pair, a reserved guest, and a waiting one. */
async function liveSlot() {
  const p = new FakeState();
  const before = await owner(OLD);
  const slot = new Slot(p, before);
  const knock = b64u(randomBytes(32));
  const host = p.accept(
    await slot.admitHost({ slot: "a".repeat(26), minute: Math.floor(p.clock / 60000), nonce: b64u(randomBytes(16)), instance: b64u(randomBytes(16)), knock, rebind: null, secretHash: before.secretHash }),
  );
  const nextOpen = () => host.sent.filter((m) => m.startsWith("open ")).at(-1)!.slice(5);

  const paired = p.accept(await slot.admitGuest());
  await slot.message(paired, "knock " + knock);
  const data = p.accept(await slot.claim(nextOpen()));
  await flush();
  assert.equal(paired.sent.at(-1), "ready");

  const reserved = p.accept(await slot.admitGuest());
  await slot.message(reserved, "knock " + knock);
  assert.equal(host.sent.filter((m) => m.startsWith("open ")).length, 2, "the second guest has a reservation");

  const fresh = p.accept(await slot.admitGuest()); // hasn't knocked yet
  await flush();
  for (const s of [host, paired, data, reserved, fresh]) assert.equal(s.closedWith, null);
  return { p, host, paired, data, reserved, fresh, token: nextOpen() };
}

describe("cloudflare build: settings changed under live sockets", () => {
  it("a drained build closes every socket 4007 at the slot's next event, before any reservation or deadline expires", async () => {
    const { p, host, paired, data, reserved, fresh } = await liveSlot();
    // The deploy lands after the reservation and the knock deadline have both run out.
    p.clock += 60_000;
    const after = new Slot(p, await owner(OLD, { DRAIN: "1" }));
    await after.alarm();
    for (const [name, s] of Object.entries({ host, paired, data, reserved, fresh })) {
      assert.deepEqual(s.closedWith, { code: 4007, reason: "drained" }, name);
    }
  });

  it("drained and a changed secret at once: 4007 for every socket, and no `waiting` first", async () => {
    const { p, host, paired, data, reserved, fresh } = await liveSlot();
    const before = reserved.sent.length;
    const after = new Slot(p, await owner(NEW, { DRAIN: "1" }));
    await after.alarm();
    // The secret check closes the old host and its pair first; the rest go 4007.
    assert.deepEqual(host.closedWith, { code: 4003, reason: "secret" });
    for (const [name, s] of Object.entries({ reserved, fresh })) assert.deepEqual(s.closedWith, { code: 4007, reason: "drained" }, name);
    assert.equal(reserved.sent.length, before, "no `waiting` before the drain closes it");
    assert.ok(paired.closedWith && data.closedWith);
  });

  it("a changed secret closes the old host 4003 secret and its pair (data 4003 secret, guest 4000 offline) at the next event", async () => {
    const { p, host, paired, data, reserved, fresh, token } = await liveSlot();
    const after = new Slot(p, await owner(NEW));
    // Any event Cloudflare delivers wakes it: here the alarm. (A `ping` isn't one: the platform
    // answers it.)
    await after.alarm();
    assert.deepEqual(host.closedWith, { code: 4003, reason: "secret" });
    assert.deepEqual(data.closedWith, { code: 4003, reason: "secret" });
    assert.deepEqual(paired.closedWith, { code: 4000, reason: "offline" });
    // Guests that aren't paired belong to no secret: the reservation is void and they wait again.
    assert.equal(reserved.closedWith, null);
    assert.equal(reserved.sent.at(-1), "waiting");
    assert.equal(fresh.closedWith, null);
    // The old host's reservation is void: a late dial with its token is refused.
    const late = await after.claim(token);
    assert.equal(late.kind === "refuse" && `${late.status} ${late.reason}`, "404 reservation");
    // The close events that follow change nothing more.
    await p.finishCloses(after);
    assert.equal(reserved.closedWith, null);
    assert.equal(reserved.sent.filter((m) => m === "waiting").length, 1);
  });

  it("the same secret under a new deploy closes nothing", async () => {
    const { p, host, paired, data, reserved, fresh, token } = await liveSlot();
    const after = new Slot(p, await owner(OLD, { COMMIT: "next" }));
    await after.alarm();
    for (const s of [host, paired, data, reserved, fresh]) assert.equal(s.closedWith, null);
    assert.ok(!reserved.sent.includes("waiting"), "the reservation stands");
    p.accept(await after.claim(token));
    assert.equal(reserved.sent.at(-1), "ready");
  });

  it("a reservation from a build without control ids must be checked again after wake", async () => {
    const { p, host, reserved, token } = await liveSlot();
    const attachment = reserved.deserializeAttachment() as { controlId?: string };
    delete attachment.controlId;
    reserved.serializeAttachment(attachment);
    const after = new Slot(p, await owner(OLD));
    assert.deepEqual(await after.claim(token), { kind: "refuse", status: 404, reason: "reservation" });
    assert.deepEqual(reserved.sent, ["waiting"]);
    await after.alarm();
    const fresh = host.sent.at(-1)!.slice(5);
    assert.notEqual(fresh, token);
    p.accept(await after.claim(fresh));
    assert.equal(reserved.sent.at(-1), "ready");
  });

  it("a control cannot refuse or claim a reservation owned by another socket", async () => {
    const { p, host, reserved, token } = await liveSlot();
    const after = new Slot(p, await owner(OLD));
    await after.alarm();
    // Keep the reservation in place to exercise the owner check independently of requeueing.
    const original = host.deserializeAttachment() as { id: string };
    host.serializeAttachment({ ...original, id: b64u(randomBytes(12)) });
    await after.message(host, "busy " + token);
    assert.equal(reserved.closedWith, null);
    assert.deepEqual(await after.claim(token), { kind: "refuse", status: 404, reason: "reservation" });
    host.serializeAttachment(original);
    p.accept(await after.claim(token));
    assert.equal(reserved.sent.at(-1), "ready");
  });

  it("a busy reply after the token expired cannot take precedence over timeout", async () => {
    const { p, host, reserved, token } = await liveSlot();
    const after = new Slot(p, await owner(OLD));
    p.clock += 10_000;
    await after.message(host, "busy " + token);
    assert.deepEqual(reserved.closedWith, { code: 4001, reason: "timeout" });
  });

  it("a slot denied by a new deploy closes every socket 4003 denied at the next event, even under a changed secret", async () => {
    for (const secret of [OLD, NEW]) {
      const { p, host, paired, data, reserved, fresh, token } = await liveSlot();
      const after = new Slot(p, await owner(secret, { DENY_SLOTS: "b".repeat(26) + ", " + "a".repeat(26) }));
      await after.alarm();
      for (const [name, s] of Object.entries({ host, paired, data, reserved, fresh })) {
        assert.deepEqual(s.closedWith, { code: 4003, reason: "denied" }, `${name}, ${secret === OLD ? "same" : "new"} secret`);
      }
      const late = await after.claim(token);
      assert.equal(late.kind === "refuse" && `${late.status} ${late.reason}`, "403 denied");
      await p.finishCloses(after);
      assert.ok(!reserved.sent.includes("waiting"), "no guest is sent back to `waiting`");
    }
  });

  it("another slot denied closes nothing here", async () => {
    const { p, host, paired, data, reserved, fresh } = await liveSlot();
    const after = new Slot(p, await owner(OLD, { DENY_SLOTS: "b".repeat(26) }));
    await after.alarm();
    for (const s of [host, paired, data, reserved, fresh]) assert.equal(s.closedWith, null);
  });

  it("a quiet denied slot (a host and nothing else; the platform answers its pings) closes when the front tells it", async () => {
    const p = new FakeState();
    const before = await owner(OLD);
    const slot = new Slot(p, before);
    const host = p.accept(
      await slot.admitHost({ slot: "a".repeat(26), minute: Math.floor(p.clock / 60000), nonce: b64u(randomBytes(16)), instance: b64u(randomBytes(16)), knock: b64u(randomBytes(32)), rebind: null, secretHash: before.secretHash }),
    );
    await flush();
    assert.equal(await p.getAlarm(), null, "nothing would wake it by itself");
    const after = new Slot(p, await owner(OLD, { DENY_SLOTS: "a".repeat(26) }));
    await after.deny();
    assert.deepEqual(host.closedWith, { code: 4003, reason: "denied" });
  });

  it("a denied slot with pairs but no control socket closes them when the front tells it, and admits nothing after", async () => {
    const { p, host, paired, data, reserved, fresh } = await liveSlot();
    // The host's control socket went before the deploy; its pairs live on (§1.4).
    host.close(1000, "");
    const mid = new Slot(p, await owner(OLD));
    await p.finishCloses(mid);
    const after = new Slot(p, await owner(OLD, { DENY_SLOTS: "a".repeat(26) }));
    // An event with no control socket to name the slot: nothing is closed yet.
    await after.message(data, Buffer.alloc(16));
    assert.equal(data.closedWith, null);
    await after.deny();
    for (const [name, s] of Object.entries({ paired, data, reserved, fresh })) assert.deepEqual(s.closedWith, { code: 4003, reason: "denied" }, name);
    // A front still on the old settings, during the deploy, is refused by the object itself.
    for (const d of [
      await after.admitHost({ slot: "a".repeat(26), minute: Math.floor(p.clock / 60000), nonce: b64u(randomBytes(16)), instance: b64u(randomBytes(16)), knock: b64u(randomBytes(32)), rebind: null, secretHash: (await owner(OLD)).secretHash }),
      await after.admitGuest(),
      await after.claim("x"),
    ]) {
      assert.equal(d.kind === "refuse" && `${d.status} ${d.reason}`, "403 denied");
    }
  });
});
