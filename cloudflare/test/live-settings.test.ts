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

const key = () => b64u(randomBytes(32));
const request = (secretHash: string | null, knock = key()) => ({
  slot: "a".repeat(26), minute: 30_000_000, nonce: b64u(randomBytes(16)), instance: b64u(randomBytes(16)),
  knock, rebind: null, secretHash,
});
const lastToken = (s: FakeSocket) => {
  assert.match(s.sent.at(-1)!, /^open [A-Za-z0-9_-]{43}$/);
  return s.sent.at(-1)!.slice(5);
};

describe("the multi-host reader with either front", () => {
  it("keeps a legacy pair and counters on wake but voids unproven v1 reservations", async () => {
    const { p, host, data, paired, reserved, token } = await liveSlot();
    for (const s of p.all) {
      const a = s.deserializeAttachment() as Record<string, unknown>;
      delete a.protocol;
      delete a.controlProtocol;
      if (s === data) delete a.knock;
      s.serializeAttachment({ ...a, v: 1, fwd: 131072, ack: 65536 });
    }
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    await slot.alarm();
    assert.equal(reserved.sent.at(-1), "waiting");
    assert.deepEqual(await slot.claim(token), { kind: "refuse", status: 404, reason: "reservation" });
    p.accept(await slot.claim(lastToken(host)));
    const copy = data.deserializeAttachment() as Record<string, unknown>;
    assert.equal(copy.knock, (paired.deserializeAttachment() as Record<string, unknown>).knock);
    assert.equal(copy.protocol, "r1");
    assert.equal(copy.v, 1);
    await slot.message(data, "ack 131072");
    await slot.message(paired, Uint8Array.of(42));
    assert.deepEqual(data.deserializeAttachment(), { ...copy, ack: 131072, fwd: 131073 });
    data.serializeAttachment({ ...copy, knock: key() });
    await new Slot(p, settings).alarm();
    for (const s of [paired, data]) assert.deepEqual(s.closedWith, { code: 4008, reason: "lost" });
  });

  it("confirms r2 before open, answers current r1 only, and preserves each proven reservation across a wake", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const a = request(settings.secretHash), b = request(settings.secretHash);
    const slot = new Slot(p, settings);
    const first = p.accept(await slot.admitGuest("r2"));
    await slot.message(first, "open " + a.knock);
    const ha = p.accept(await slot.admitHost(a, "r2"));
    assert.equal(ha.sent[0], "admitted");
    const ta = lastToken(ha);
    const hb = p.accept(await slot.admitHost(b));
    const guest = p.accept(await slot.admitGuest("r2"));
    const offline = key();
    await slot.message(guest, "open any " + [offline, b.knock, a.knock].join(" "));
    const tb = lastToken(hb);
    assert.equal(hb.sent.length, 1);
    assert.ok(!JSON.stringify(p.all.map((s) => s.deserializeAttachment())).includes(offline));
    await slot.message(hb, "admit?");
    assert.equal(hb.sent.at(-1), "admitted");
    const next = new Slot(p, settings);
    await next.message(ha, "busy " + tb);
    assert.deepEqual(await next.claim(ta), { kind: "refuse", status: 404, reason: "reservation" });
    p.accept(await next.claim(tb));
    p.accept(await next.claim(ta, "r2"));
    assert.equal(first.sent.at(-1), "ready host=" + a.knock);
    assert.equal(guest.sent.at(-1), "ready host=" + b.knock);
    const replacement = p.accept(await next.admitHost(request(settings.secretHash, b.knock), "r2"));
    await next.message(hb, "admit?");
    assert.equal(hb.sent.length, 2);
    assert.deepEqual(replacement.sent, ["admitted"]);
    assert.equal(await p.getAlarm(), null);
  });

  it("rejects front/object skew before saving a known bit or remembering a nonce", async () => {
    const open = await readSettings({ MODE: "open", DOMAIN: "relay.example" });
    const first = await owner(OLD), second = await owner(NEW);
    for (const settings of [open, first, second]) {
      const p = new FakeState();
      const slot = new Slot(p, settings);
      const a = request(settings.secretHash);
      for (const secretHash of [undefined, "no", "f".repeat(63), null, first.secretHash, second.secretHash]) {
        if (secretHash === settings.secretHash) continue;
        for (const protocol of ["r1", "r2"] as const) {
          const denied = await slot.admitHost({ ...a, secretHash: secretHash! }, protocol);
          assert.deepEqual(denied, { kind: "refuse", status: 401, reason: "secret" });
        }
      }
      assert.equal(await p.get("known"), undefined);
      assert.equal(slot.replayMemoryUntil(), null);
      const host = p.accept(await slot.admitHost(a, "r2"));
      assert.deepEqual(host.sent, ["admitted"]);
      assert.equal(await p.get("known"), true);
    }
  });

  it("a mismatched secret cannot replace a live control or move a binding, warm or cold", async () => {
    const settings = await owner(NEW, { DOMAIN: "" });
    const old = await owner(OLD);
    const p = new FakeState();
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash);
    const host = p.accept(await slot.admitHost(a));
    const guest = p.accept(await slot.admitGuest());
    await slot.message(guest, "knock " + a.knock);
    const token = lastToken(host);
    const binding = await p.get("binding");
    const attempt = request(old.secretHash, a.knock);
    const move = { ...attempt, slot: "b".repeat(26), rebind: a.slot };
    const cold = new Slot(p, settings);
    for (const reader of [slot, cold]) {
      for (const admission of [attempt, move]) {
        assert.deepEqual(await reader.admitHost(admission, "r2"), { kind: "refuse", status: 401, reason: "secret" });
        assert.deepEqual(await p.get("binding"), binding);
        assert.equal(host.closedWith, null);
      }
    }
    p.accept(await cold.claim(token));
    const aborted = await cold.admitHost({ ...move, secretHash: settings.secretHash }, "r2");
    assert.equal(aborted.kind, "accept");
    await aborted.abort!();
    assert.deepEqual(await p.get("binding"), binding);
    assert.equal(await cold.bound(), a.slot);
    const next = p.accept(await cold.admitHost({ ...move, secretHash: settings.secretHash }, "r2"));
    assert.deepEqual(next.sent, ["admitted"]);
    for (const s of [host, guest]) assert.deepEqual(s.closedWith, { code: 4003, reason: "rebound" });
  });

  it("an object under drain cannot confirm or pair even through an older front", async () => {
    const { p, host, token } = await liveSlot();
    const settings = await owner(OLD, { DRAIN: "1" });
    const slot = new Slot(p, settings);
    const drained = { kind: "refuse", status: 503, reason: "drained" };
    assert.deepEqual(await slot.admitHost(request(settings.secretHash), "r2"), drained);
    assert.deepEqual(await slot.claim(token), drained);
    assert.deepEqual(await slot.admitGuest(), drained);
    await slot.message(host, "admit?");
    assert.ok(!host.sent.includes("admitted"));
    for (const s of p.all) assert.deepEqual(s.closedWith, { code: 4007, reason: "drained" });
  });

  it("counts a surviving pair, allows its own host back, and releases the place on final close", async () => {
    const settings = await owner(OLD, { MAX_HOSTS: "1" });
    const { p, host, paired, reserved } = await liveSlot();
    const slot = new Slot(p, settings);
    const knock = (host.deserializeAttachment() as { knock: string }).knock;
    await slot.closed(host, 1006, "");
    const b = request(settings.secretHash);
    const full = { kind: "refuse", status: 503, reason: "slot-full" };
    assert.deepEqual(await slot.admitHost(b, "r2"), full);
    const back = p.accept(await slot.admitHost(request(settings.secretHash, knock), "r2"));
    assert.equal(back.sent[0], "admitted");
    const claim = await slot.claim(lastToken(back), "r2");
    assert.equal(claim.kind, "accept");
    await claim.abort!();
    assert.deepEqual(reserved.closedWith, { code: 4008, reason: "lost" });
    await slot.closed(back, 1006, "");
    assert.deepEqual(await slot.admitHost(b), full);
    await slot.closed(paired, 1006, "");
    p.accept(await slot.admitHost(b));
  });
});

describe("per-host deadlines and seats", () => {
  it("uses the first reservation deadline even if pings never wake the object", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash), b = request(settings.secretHash);
    const ha = p.accept(await slot.admitHost(a, "r2"));
    const hb = p.accept(await slot.admitHost(b, "r2"));
    const first = p.accept(await slot.admitGuest("r2"));
    await slot.message(first, "open " + a.knock);
    const deadline = p.clock + 10000;
    // The earlier knock alarm may be retained, and must then reschedule the reservation.
    p.clock += settings.timing.knockMs;
    await slot.alarm();
    assert.equal(await p.getAlarm(), deadline);
    p.clock += 50;
    const second = p.accept(await slot.admitGuest("r2"));
    await slot.message(second, "open " + b.knock);
    p.clock = deadline;
    await slot.alarm();
    assert.deepEqual(first.closedWith, { code: 4001, reason: "timeout" });
    assert.equal(await p.getAlarm(), deadline + settings.timing.knockMs + 50);
    p.accept(await slot.claim(lastToken(hb), "r2"));
    assert.deepEqual(await slot.claim(lastToken(ha), "r2"), { kind: "refuse", status: 404, reason: "reservation" });
    assert.equal(await p.getAlarm(), null);
  });

  it("limits guesses across knocks, including guests returning to waiting", async () => {
    const p = new FakeState();
    const settings = await owner(OLD, { MAX_HOSTS: "1" });
    const slot = new Slot(p, settings);
    const guesses = [];
    for (let i = 0; i < 17; i++) {
      const guest = p.accept(await slot.admitGuest("r2"));
      await slot.message(guest, "open " + key());
      guesses.push(guest);
    }
    assert.deepEqual(guesses[0]!.closedWith, { code: 4000, reason: "evicted" });
    const a = request(settings.secretHash);
    const host = p.accept(await slot.admitHost(a));
    const named = p.accept(await slot.admitGuest("r2"));
    await slot.message(named, "open " + a.knock);
    const any = p.accept(await slot.admitGuest("r2"));
    await slot.message(any, "open any " + a.knock);
    await slot.closed(host, 1006, "");
    assert.deepEqual(any.closedWith, { code: 4000, reason: "offline" });
    assert.deepEqual(named.sent, ["waiting"]);
    assert.deepEqual(guesses[1]!.closedWith, { code: 4000, reason: "evicted" });
    for (const guest of guesses.slice(2)) assert.equal(guest.closedWith, null);
  });

  it("auto-ping, expiry and recovery are independent for each host", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash), b = request(settings.secretHash);
    const ha = p.accept(await slot.admitHost(a, "r2"));
    const hb = p.accept(await slot.admitHost(b, "r2"));
    const last = p.clock;
    p.autoPing = (s?: RelaySocket) => s === ha ? last : p.clock;
    p.clock += 45001;
    const guest = p.accept(await slot.admitGuest("r2"));
    await slot.message(guest, "open " + a.knock);
    assert.deepEqual(guest.sent, ["waiting"]);
    const offered = p.accept(await slot.admitGuest("r2"));
    await slot.message(offered, "open any " + a.knock + " " + b.knock);
    p.accept(await slot.claim(lastToken(hb), "r2"));
    assert.deepEqual(offered.sent, ["ready host=" + b.knock]);
    assert.ok((await p.getAlarm())! <= p.clock + settings.timing.pollMs);
    p.clock += 16000;
    await slot.alarm();
    assert.deepEqual(ha.closedWith, { code: 4008, reason: "heartbeat" });
    assert.equal(hb.closedWith, null);
    const replacement = p.accept(await slot.admitHost(request(settings.secretHash, a.knock), "r2"));
    assert.equal(replacement.sent[0], "admitted");
    p.accept(await slot.claim(lastToken(replacement), "r2"));
    assert.equal(guest.sent.at(-1), "ready host=" + a.knock);
  });
});

describe("reader rollout and rollback", () => {
  it("writes main-readable v1 on r1 and preserves new ownership fields on another wake", async () => {
    const { p, host, reserved, token } = await liveSlot();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    await slot.alarm();
    for (const s of p.all) {
      const a = s.deserializeAttachment() as { v: number; protocol: string };
      assert.equal(a.v, 1);
      assert.equal(a.protocol, "r1");
      assert.equal(s.closedWith, null);
    }
    assert.equal(token, lastToken(host));
    p.accept(await slot.claim(token));
    assert.equal(reserved.sent.at(-1), "ready");
    const r2 = p.accept(await slot.admitGuest("r2"));
    assert.equal((r2.deserializeAttachment() as { v: number }).v, 2);
  });

  it("keeps a single r1 control beside other r2 hosts, including at the host limit", async () => {
    const p = new FakeState();
    const settings = await owner(OLD, { MAX_HOSTS: "2" });
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash), b = request(settings.secretHash);
    const old = p.accept(await slot.admitHost(a));
    const other = p.accept(await slot.admitHost(b, "r2"));
    const next = p.accept(await slot.admitHost(request(settings.secretHash)));
    assert.deepEqual(old.closedWith, { code: 4004, reason: "replaced" });
    assert.equal(other.closedWith, null);
    assert.equal(next.closedWith, null);
    p.accept(await slot.admitHost(request(settings.secretHash, b.knock)));
    for (const s of [other, next]) assert.deepEqual(s.closedWith, { code: 4004, reason: "replaced" });
  });

  it("bounds r1 across distinct guesses, counting assigned and unassigned seats together", async () => {
    const p = new FakeState();
    const slot = new Slot(p, await owner(OLD));
    const waiting = [];
    for (let i = 0; i < 17; i++) {
      const g = p.accept(await slot.admitGuest());
      await slot.message(g, "knock " + key());
      waiting.push(g);
      p.clock++;
    }
    assert.deepEqual(waiting[0]!.closedWith, { code: 4000, reason: "evicted" });
    for (let i = 0; i < 9; i++) p.accept(await slot.admitGuest());
    assert.deepEqual(waiting[1]!.closedWith, { code: 4000, reason: "evicted" });
    for (const s of waiting.slice(2)) assert.equal(s.closedWith, null);
  });

  for (const reconnect of ["disconnect", "replacement", "legacy wake"] as const) {
    it("keeps all 24 queued r1 guests through " + reconnect + " and serves them in order", async () => {
      const p = new FakeState();
      const settings = await owner(OLD, { MAX_HOSTS: "1" });
      let slot = new Slot(p, settings);
      const a = request(settings.secretHash);
      const host = p.accept(await slot.admitHost(a));
      const guests = [];
      for (let i = 0; i < 24; i++) {
        const g = p.accept(await slot.admitGuest());
        await slot.message(g, "knock " + a.knock);
        guests.push(g);
      }
      assert.equal(host.sent.length, 8);
      const old = lastToken(host);
      // Let the open bucket refill before reconnecting.
      p.clock += 2000;
      let next = host;
      if (reconnect === "legacy wake") {
        for (const g of guests) {
          const attachment = g.deserializeAttachment() as Record<string, unknown>;
          delete attachment.controlProtocol;
          delete attachment.protocol;
          g.serializeAttachment(attachment);
        }
        slot = new Slot(p, settings);
        await slot.alarm();
      } else {
        if (reconnect === "disconnect") {
          await slot.closed(host, 1006, "");
          for (const g of guests) assert.equal(g.closedWith, null);
        }
        next = p.accept(await slot.admitHost({ ...a, nonce: b64u(randomBytes(16)) }));
      }
      const offset = next === host ? 8 : 0;
      assert.deepEqual(await slot.claim(old), { kind: "refuse", status: 404, reason: "reservation" });
      for (const g of guests) {
        assert.equal(g.closedWith, null);
        assert.deepEqual(g.sent, ["waiting"]);
      }
      for (const [i, g] of guests.entries()) {
        const open = next.sent[offset + i]!;
        assert.match(open, /^open /);
        const data = p.accept(await slot.claim(open.slice(5)));
        assert.equal(g.sent.at(-1), "ready");
        // Finish each pair to leave room for the rest of the queue.
        await slot.closed(data, 1000, "");
        p.clock += 250;
        await slot.alarm();
      }
    });
  }

  it("a new r1 knock evicts only one waiting guest after a large requeue", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash);
    const host = p.accept(await slot.admitHost(a));
    const guests = [];
    for (let i = 0; i < 20; i++) {
      const g = p.accept(await slot.admitGuest());
      await slot.message(g, "knock " + a.knock);
      guests.push(g);
    }
    await slot.closed(host, 1006, "");
    p.clock++;
    const next = p.accept(await slot.admitGuest());
    await slot.message(next, "knock " + key());
    assert.deepEqual(guests[0]!.closedWith, { code: 4000, reason: "evicted" });
    for (const g of [...guests.slice(1), next]) assert.equal(g.closedWith, null);
  });

  it("an older socket sending its first r1 knock evicts an existing waiter, never itself", async () => {
    const p = new FakeState();
    const slot = new Slot(p, await owner(OLD));
    const delayed = p.accept(await slot.admitGuest());
    const waiting = [];
    for (let i = 0; i < 16; i++) {
      p.clock++;
      const g = p.accept(await slot.admitGuest());
      await slot.message(g, "knock " + key());
      waiting.push(g);
    }
    await slot.message(delayed, "knock " + key());
    assert.deepEqual(waiting[0]!.closedWith, { code: 4000, reason: "evicted" });
    assert.equal(delayed.closedWith, null);
    assert.deepEqual(delayed.sent, ["waiting"]);
  });

  it("an r1 ping after sleep can restore liveness before the next sweep", async () => {
    const p = new FakeState();
    p.autoPing = () => null;
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash);
    const host = p.accept(await slot.admitHost(a));
    p.clock += 60001;
    await slot.message(host, "ping");
    assert.deepEqual(host.sent, ["pong"]);
    assert.equal(host.closedWith, null);
    const g = p.accept(await slot.admitGuest());
    await slot.message(g, "knock " + a.knock);
    p.accept(await slot.claim(lastToken(host)));
  });

  it("r1 waits behind eight reservations even with eight pairs, then takes a released turn", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash);
    const host = p.accept(await slot.admitHost(a));
    const knock = async () => {
      const g = p.accept(await slot.admitGuest());
      await slot.message(g, "knock " + a.knock);
      return g;
    };
    for (let i = 0; i < 8; i++) {
      await knock();
      p.accept(await slot.claim(lastToken(host)));
    }
    p.clock += 2000;
    for (let i = 0; i < 8; i++) await knock();
    const token = lastToken(host);
    const late = await knock();
    assert.equal(late.closedWith, null);
    p.clock += 250;
    await slot.message(host, "busy " + token);
    assert.notEqual(lastToken(host), token);
    p.accept(await slot.claim(lastToken(host)));
    assert.equal(late.sent.at(-1), "ready");
  });

  it("bounds pending seats per knock and refuses the 25th while another host can serve", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const a = request(settings.secretHash), b = request(settings.secretHash);
    const ha = p.accept(await slot.admitHost(a, "r2"));
    const hb = p.accept(await slot.admitHost(b, "r2"));
    for (let i = 0; i < 25; i++) {
      const g = p.accept(await slot.admitGuest("r2"));
      await slot.message(g, "open " + a.knock);
      assert.deepEqual(g.closedWith, i === 24 ? { code: 4001, reason: "full" } : null);
    }
    assert.equal(ha.sent.length, 9);
    const other = p.accept(await slot.admitGuest("r2"));
    await slot.message(other, "open any " + a.knock + " " + b.knock);
    p.accept(await slot.claim(lastToken(hb), "r2"));
    assert.deepEqual(other.sent, ["ready host=" + b.knock]);
  });

  it("allows 16 hosts and 712 offer bytes by default, refusing host 17 and byte 713", async () => {
    const p = new FakeState();
    const settings = await owner(OLD);
    const slot = new Slot(p, settings);
    const keys = Array.from({ length: 16 }, key);
    const hosts = [];
    for (const k of keys) hosts.push(p.accept(await slot.admitHost(request(settings.secretHash, k), "r2")));
    assert.deepEqual(await slot.admitHost(request(settings.secretHash), "r2"), { kind: "refuse", status: 503, reason: "slot-full" });
    const msg = "open any " + keys.join(" ");
    assert.equal(msg.length, 712);
    const g = p.accept(await slot.admitGuest("r2"));
    await slot.message(g, msg);
    p.accept(await slot.claim(lastToken(hosts[0]!), "r2"));
    assert.equal(g.sent.at(-1), "ready host=" + keys[0]);
    const bad = p.accept(await slot.admitGuest("r2"));
    await slot.message(bad, msg + " ");
    assert.deepEqual(bad.closedWith, { code: 4006, reason: "size retry=5" });
  });
});
