// SPDX-License-Identifier: AGPL-3.0-or-later
// One slot's state machine (PROTOCOL.md §1.4–§1.11), written against a platform shaped like a
// hibernating Durable Object: state lives in socket attachments, deadlines in one alarm, and the
// object can be rebuilt from its sockets at any event. The Node build supplies the same shape.

import type { Admission } from "./admit.ts";
import { ascii, b64uDecode, equalBytes, randomToken } from "./bytes.ts";
import { crossCode, reasonOf } from "./codes.ts";
import type { Settings } from "./settings.ts";

export interface RelaySocket {
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  /** Node only: Cloudflare's is always 0 (P5). */
  readonly bufferedAmount?: number;
}

export interface Platform {
  now(): number;
  /** Open sockets with this tag (all with none). */
  sockets(tag?: string): RelaySocket[];
  /** When the platform last auto-answered a `ping` on this socket, ms; null if never. */
  autoPing(socket: RelaySocket): number | null;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  /** Node: close a pair when a socket's bufferedAmount passes the cap. */
  checkBuffered: boolean;
}

export type Protocol = "r1" | "r2";
// Keep r1 attachments readable by the pre-reader build during a rollback.
const version = (protocol: Protocol) => protocol === "r1" ? 1 : 2;

type GuestState = "new" | "waiting" | "checked" | "pairing" | "spliced";

interface Base {
  v: number;
  protocol: Protocol;
  id: string;
  at: number;
  /** Set just before the relay closes the socket, so lookups skip it while it closes. */
  gone?: boolean;
}
export interface ControlA extends Base {
  role: "control";
  slot: string;
  instance: string;
  knock: string;
  sh: string | null;
  /** The admission it came in on: a same-instance replay of it, or of anything older, is refused. */
  minute: number;
  nonce: string;
}
export interface GuestA extends Base {
  role: "guest";
  state: GuestState;
  knock?: string;
  /** Socket that checked the knock and owns any reservation, even across a wake. */
  controlId?: string;
  controlProtocol?: Protocol;
  any?: boolean;
  token?: string;
  tokenAt?: number;
  peer?: string;
  /** Binary bytes forwarded to this socket, and its last good receipt. */
  fwd: number;
  ack: number;
}
export interface DataA extends Base {
  role: "data";
  knock: string;
  peer: string;
  sh: string | null;
  fwd: number;
  ack: number;
}
type Control = { s: RelaySocket; a: ControlA };
type Guest = { s: RelaySocket; a: GuestA };
export type Attachment = ControlA | GuestA | DataA;

/** What a shell does with an upgrade the slot has decided. */
export type Decision =
  | { kind: "accept"; tags: string[]; attachment: Attachment; after: (s: RelaySocket) => void; abort?: () => Promise<void> }
  | { kind: "refuse"; status: number; reason: string };

const att = (s: RelaySocket): Attachment | null => {
  try {
    const a = s.deserializeAttachment() as Attachment | null;
    return a && typeof a === "object" ? a : null;
  } catch {
    return null;
  }
};

const size = (m: string | ArrayBuffer | ArrayBufferView): number =>
  typeof m === "string" ? new TextEncoder().encode(m).length : m.byteLength;

interface Binding {
  slot: string;
  /** The admission minute that last moved it; a move from an earlier one is a replay (§1.9). */
  minute: number;
  /** The nonces of the admissions that moved it in that minute: one of them again is a replay. */
  nonces?: string[];
}

/** Same-minute moves remembered; past it, a move waits for the next minute. */
const MOVES_PER_MINUTE = 32;

const knockEq = (a: string, b: string): boolean => {
  const x = b64uDecode(a);
  const y = b64uDecode(b);
  return !!x && !!y && equalBytes(x, y);
};

const ACK_RE = /^ack ([1-9][0-9]{0,14})$/;
const STEP_MIN = 64 * 1024;

export class Slot {
  private readonly p: Platform;
  private readonly s: Settings;
  private woke = false;
  private alarmAt: number | null = null;
  /** Admission nonces seen: nonce → minute. Memory only (§1.4). */
  private readonly nonces = new Map<string, number>();
  /** Pings this code answered itself (Node, or a ping the platform didn't auto-answer). */
  private readonly pings = new WeakMap<RelaySocket, number>();
  /**
   * Per sending socket id: bytes sent in each of the last 10 whole seconds (a ring, by second).
   * Memory only: an object hibernates only after 10 s of quiet, when the window is empty anyway.
   */
  private readonly windows = new Map<string, { second: number; ring: number[] }>();
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private binding: Binding | null | undefined = undefined;
  /** Whether a host was ever admitted on this slot: kept, and written once (§1.11, new slots). Read
   *  only when a host comes, so the slot's other wakes cost no storage read. */
  private known: boolean | undefined = undefined;

  constructor(platform: Platform, settings: Settings) {
    this.p = platform;
    this.s = settings;
  }

  // ---- lookups -------------------------------------------------------------------------------

  private live(tag?: string): { s: RelaySocket; a: Attachment }[] {
    const out: { s: RelaySocket; a: Attachment }[] = [];
    for (const s of this.p.sockets(tag)) {
      const a = att(s);
      if (a && (a.v === 1 || a.v === 2) && !a.gone) out.push({ s, a });
    }
    return out;
  }

  private controls(): Control[] {
    return this.live("control") as Control[];
  }

  private liveControls(now: number): Control[] {
    return this.controls().filter(({ s, a }) => now - this.lastPing(s, a) <= 1.5 * this.s.timing.pingMs);
  }

  private guests(): Guest[] {
    return this.live("guest") as Guest[];
  }

  /** A pair still holds its host's place after the control disconnects. */
  private occupied(replacingR1With?: string): Set<string> {
    const keys = new Set<string>();
    for (const { a } of this.controls()) {
      if (replacingR1With && a.protocol === "r1" && a.knock !== replacingR1With) continue;
      keys.add(a.knock);
    }
    for (const { a } of this.guests()) if (a.state === "spliced" && a.knock) keys.add(a.knock);
    return keys;
  }

  private byId(tag: string): { s: RelaySocket; a: Attachment } | null {
    return this.live(tag)[0] ?? null;
  }

  private peerOf(a: Attachment): { s: RelaySocket; a: GuestA | DataA } | null {
    if (a.role === "guest" && a.state === "spliced" && a.peer) return this.byId("d:" + a.peer) as { s: RelaySocket; a: DataA } | null;
    if (a.role === "data") return this.byId("g:" + a.peer) as { s: RelaySocket; a: GuestA } | null;
    return null;
  }

  private lastPing(s: RelaySocket, a: ControlA): number {
    return Math.max(a.at, this.pings.get(s) ?? 0, this.p.autoPing(s) ?? 0);
  }

  private save(s: RelaySocket, a: Attachment): void {
    try {
      s.serializeAttachment(a);
    } catch {
      // closed under us
    }
  }

  /** Close a socket the relay ends, marking it first so it drops out of every lookup. */
  private shut(s: RelaySocket, code: number, reason: string): void {
    const a = att(s);
    if (a && !a.gone) this.save(s, { ...a, gone: true });
    try {
      s.close(code, reason);
    } catch {
      // already closed
    }
  }

  private shutPair(s: RelaySocket, code: number, reason: string, peerCode = code, peerReason = reason): void {
    const a = att(s);
    const peer = a ? this.peerOf(a) : null;
    this.shut(s, code, reason);
    if (peer) this.shut(peer.s, peerCode, peerReason);
    this.trimWaiting();
  }

  // ---- once per wake ---------------------------------------------------------------------------

  /** The first event after the object starts: rebuild from attachments (§1.4, §1.11). */
  private async wake(): Promise<void> {
    if (this.woke) return;
    this.woke = true;
    this.alarmAt = await this.p.getAlarm();
    if (this.s.layout === "single") this.binding = (await this.p.get<Binding | null>("binding")) ?? null;
    const sockets = this.p.sockets();
    // Read v1 controls before checking deny. A v1 data socket gets its knock from
    // its reciprocal guest after reading both attachments.
    if (this.s.layout === "wildcard" && sockets.some((socket) => {
      const a = att(socket);
      return a?.role === "control" && !a.gone && this.s.deniedSlots.has(a.slot);
    })) {
      this.turnAway();
      return;
    }
    const oldData: { s: RelaySocket; a: DataA }[] = [];
    for (const s of sockets) {
      const a = att(s);
      if (!a || (a.v !== 1 && a.v !== 2)) this.shut(s, 4008, "lost");
      else if (a.v === 1 && !a.gone && a.protocol === undefined) {
        a.protocol = "r1";
        if (a.role === "data") oldData.push({ s, a });
        if (a.role === "guest") {
          delete a.controlProtocol;
          delete a.any;
        }
        this.save(s, a);
      } else if ((a.protocol !== "r1" && a.protocol !== "r2") || a.v !== version(a.protocol)) {
        this.shut(s, 4008, "lost");
      }
    }
    for (const { s, a } of oldData) {
      const guest = this.peerOf(a)?.a;
      if (guest?.role === "guest" && guest.peer === a.id && guest.knock) this.save(s, { ...a, knock: guest.knock });
    }
    for (const { s, a } of this.live()) {
      if (a.role === "data" || (a.role === "guest" && a.state === "spliced")) {
        const peer = this.peerOf(a);
        if (!peer || peer.a.peer !== a.id || peer.a.role === a.role || !a.knock || a.knock !== peer.a.knock ||
            (peer.a.role === "guest" && peer.a.state !== "spliced")) {
          this.shut(s, 4008, "lost");
          continue;
        }
      }
      if (this.s.mode === "owner" && (a.role === "control" || a.role === "data") && !this.acceptsSecret(a.sh)) {
        if (a.role === "control") this.shut(s, 4003, "secret");
        else this.shutPair(s, 4003, "secret", 4000, "offline");
      }
    }
    if (this.s.drained) await this.settle();
    else this.requeueGuests();
  }

  private expireControls(now: number): boolean {
    let expired = false;
    for (const { s, a } of this.controls()) {
      if (now - this.lastPing(s, a) > 2 * this.s.timing.pingMs) {
        this.shut(s, 4008, "heartbeat");
        expired = true;
      }
    }
    if (expired) this.requeueGuests();
    return expired;
  }

  /** Every event ends here: drain, liveness, deadlines, the queue, then the alarm. */
  private async settle(): Promise<void> {
    const now = this.p.now();
    if (this.s.drained) {
      for (const { s } of this.live()) this.shut(s, 4007, "drained");
      await this.reschedule(null);
      return;
    }
    const t = this.s.timing;
    this.expireControls(now);
    const live = this.liveControls(now);
    const byKnock = new Map(live.map((c) => [c.a.knock, c]));
    const queues = new Map<string, Guest[]>();
    let next: number | null = null;
    let pending = false;
    const soon = (at: number) => {
      next = next === null ? at : Math.min(next, at);
    };

    for (const { s, a } of this.guests()) {
      if (a.state === "new") {
        if (now >= a.at + t.knockMs) this.shut(s, 4006, "knock retry=5");
        else soon(a.at + t.knockMs);
        continue;
      }
      if (a.state === "waiting" || a.state === "checked") {
        if (now >= a.at + t.waitMs) {
          this.shut(s, 4000, "offline");
          continue;
        }
        soon(a.at + t.waitMs);
        pending = true;
      }
      let guest = a;
      if (a.state === "waiting" && live.length) {
        const match = byKnock.get(a.knock!);
        if (match && knockEq(a.knock!, match.a.knock)) {
          guest = { ...a, state: "checked", controlId: match.a.id, controlProtocol: match.a.protocol };
          this.save(s, guest);
        } else if (a.protocol === "r1") {
          this.shut(s, 4002, "unknown-phone");
          continue;
        }
      } else if (a.state === "pairing") {
        const deadline = (a.tokenAt ?? 0) + t.pairMs;
        if (now >= deadline) {
          this.shut(s, 4001, "timeout");
          continue;
        }
        soon(deadline);
      }
      const key = guest.knock!;
      const group = queues.get(key) ?? [];
      group.push({ s, a: guest });
      queues.set(key, group);
    }

    for (const control of live) {
      const guests = queues.get(control.a.knock);
      if (!guests) continue;
      this.pump(control, guests, now, soon);
    }
    // An automatic pong can make a stale host live without waking the object.
    if (pending && this.controls().length) soon(now + t.pollMs);
    for (const [key, b] of this.buckets) {
      if (now - b.at >= (1000 * this.s.openBurst) / this.s.openRate) this.buckets.delete(key);
    }
    await this.reschedule(next);
  }

  /** Move checked guests to pairing at the open rate. Schedule new deadlines in this same event. */
  private pump(control: Control, gs: Guest[], now: number, soon: (at: number) => void): void {
    const bucket = this.buckets.get(control.a.knock) ?? { tokens: this.s.openBurst, at: now };
    bucket.tokens = Math.min(this.s.openBurst, bucket.tokens + ((now - bucket.at) / 1000) * this.s.openRate);
    bucket.at = now;
    this.buckets.set(control.a.knock, bucket);
    let reserved = gs.filter(({ a }) => a.state === "pairing").length;
    const paired = gs.filter(({ a }) => a.state === "spliced").length;
    const queue = gs.filter(({ a }) => a.state === "checked" && a.controlId === control.a.id).sort((x, y) => x.a.at - y.a.at);
    for (const { s, a } of queue) {
      // In r1 the guest gets a turn only once a reservation is free. A busy
      // reply may free pair capacity too, even if all 16 places are in use.
      const noReservation = reserved >= this.s.reservations;
      if (a.protocol === "r1" && noReservation) continue;
      if (reserved + paired >= this.s.pairs) {
        this.shut(s, 4001, "pairs");
        continue;
      }
      if (noReservation) continue;
      // Refills and spends leave the bucket a hair under a whole token (0.9999999999999976):
      // that counts as one, or the next turn would come a fraction of a millisecond away.
      if (bucket.tokens < 1 - 1e-9) return soon(now + ((1 - bucket.tokens) / this.s.openRate) * 1000);
      bucket.tokens -= 1;
      const token = randomToken();
      this.save(s, { ...a, state: "pairing", token, tokenAt: now });
      soon(now + this.s.timing.pairMs);
      try {
        control.s.send("open " + token);
      } catch {
        // its close event follows
      }
      reserved++;
    }
  }

  private async reschedule(next: number | null): Promise<void> {
    if (next === null) {
      if (this.alarmAt !== null) {
        this.alarmAt = null;
        await this.p.deleteAlarm();
      }
      return;
    }
    // Whole milliseconds, and never at or before now: an alarm set from inside the alarm handler
    // for the millisecond that handler runs for never fired (workerd), and the queue stalled.
    next = Math.max(Math.ceil(next), Math.floor(this.p.now()) + 1);
    // Keep an earlier alarm: firing early only reschedules. Saves a storage write per event.
    if (this.alarmAt !== null && this.alarmAt <= next && this.alarmAt > this.p.now()) return;
    this.alarmAt = next;
    await this.p.setAlarm(next);
  }

  /** A checked knock and its token belong to one control socket, even on a same-instance redial. */
  private requeueGuests(): void {
    const controls = this.controls();
    for (const { s, a } of this.guests()) {
      if (a.state !== "checked" && a.state !== "pairing") continue;
      if (controls.some((c) => c.a.id === a.controlId && c.a.protocol === a.controlProtocol && c.a.knock === a.knock)) continue;
      if (a.any) {
        this.shut(s, 4000, "offline");
        continue;
      }
      const { token: _t, tokenAt: _ta, controlId: _c, controlProtocol: _p, ...rest } = a;
      this.save(s, { ...rest, state: "waiting", at: this.p.now() });
      try {
        s.send("waiting");
      } catch {
        // closing
      }
    }
    this.trimWaiting();
  }

  private trimWaiting(arrival?: GuestA): void {
    const occupied = this.occupied();
    const counts = new Map<string, number>();
    let unclaimed = 0;
    // Keep the newest seats. Reverse first to break equal timestamps in arrival order.
    const waiting = this.guests().filter(({ a }) => a.state === "waiting").reverse().sort((x, y) => y.a.at - x.a.at);
    // r1 applies its waiting limit once per new knock. Loss of a control can
    // return up to 24 guests at once, none of whom should lose their seats.
    const legacy = waiting.filter(({ a }) => a.protocol === "r1");
    if (arrival?.protocol === "r1" && legacy.length > this.s.waitingMax) {
      // A late first knock may come from the oldest socket. Only guests
      // already waiting before this knock are candidates for eviction.
      const index = legacy.findLastIndex(({ a }) => a.id !== arrival.id);
      const oldest = legacy.splice(index, 1)[0]!;
      this.shut(oldest.s, 4000, "evicted");
      waiting.splice(waiting.indexOf(oldest), 1);
    }
    // Preserve the r1 overflow through later sweeps too, including a pair
    // closing or a wake. It still consumes capacity for r2 waiters.
    const protect = !arrival || legacy.length > this.s.waitingMax;
    const ordered = protect ? [...legacy, ...waiting.filter(({ a }) => a.protocol === "r2")] : waiting;
    for (const { s, a } of ordered) {
      const k = a.knock!;
      const count = counts.get(k) ?? 0;
      const full = count >= this.s.waitingMax || (!occupied.has(k) && unclaimed >= this.s.waitingMax * this.s.maxHosts);
      if (full && !(protect && a.protocol === "r1")) {
        this.shut(s, 4000, "evicted");
        continue;
      }
      counts.set(k, count + 1);
      if (!occupied.has(k)) unclaimed++;
    }
  }

  /** Set once this slot is known to be denied: every socket is closed, and nothing is admitted. */
  private denied = false;

  /** Close every socket `4003 denied`, those with an attachment it can't read too. */
  private turnAway(): void {
    this.denied = true;
    for (const s of this.p.sockets()) this.shut(s, 4003, "denied");
  }

  /**
   * The front says the operator denied this slot (`DENY_SLOTS`, §1.12). It tells the object on each
   * request to the slot under /r1/ or /r2/, so a quiet slot (pings the platform answers, a pair with no
   * traffic) and one with no control socket hear it too.
   */
  async deny(): Promise<void> {
    await this.wake();
    this.turnAway();
  }

  // ---- upgrades --------------------------------------------------------------------------------

  /** Front and object can run different settings during a deployment. Check before
   *  replay, storage and rebind. A null verified hash denotes an open-mode front. */
  private acceptsSecret(hash: string | null): boolean {
    if (this.s.mode === "open") return hash === null;
    return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && !!this.s.secretHash &&
      equalBytes(ascii(hash), ascii(this.s.secretHash));
  }

  private unavailable(): Decision | null {
    if (this.denied) return { kind: "refuse", status: 403, reason: "denied" };
    if (this.s.drained) return { kind: "refuse", status: 503, reason: "drained" };
    if (!this.s.configured) return { kind: "refuse", status: 503, reason: "unconfigured" };
    return null;
  }

  async admitHost(adm: Admission, protocol: Protocol = "r1"): Promise<Decision> {
    await this.wake();
    if (this.s.deniedSlots.has(adm.slot)) this.turnAway();
    const refusal = this.unavailable();
    if (refusal) return refusal;
    if (!this.acceptsSecret(adm.secretHash)) return { kind: "refuse", status: 401, reason: "secret" };
    const now = this.p.now();
    this.expireControls(now);
    const minute = Math.floor(now / 60000);
    for (const [n, m] of this.nonces) if (m < minute - 1) this.nonces.delete(n);
    if (this.nonces.has(adm.nonce)) return { kind: "refuse", status: 409, reason: "replay" };
    // A legacy control also replaces the one r1 incumbent, even across a
    // change of host key. Other r2 controls can keep serving their own keys.
    const replaces = (a: ControlA) => a.knock === adm.knock || (protocol === "r1" && a.protocol === "r1");
    // Survives hibernation: the current control socket remembers the admission it came in on.
    for (const { a } of this.controls()) {
      if (a.slot !== adm.slot || !replaces(a)) continue;
      if (a.instance === adm.instance && (a.nonce === adm.nonce || adm.minute < a.minute)) {
        return { kind: "refuse", status: 409, reason: "replay" };
      }
    }

    // A successful rebind starts empty. A reconnect never needs an extra place.
    if (this.s.layout === "wildcard" || this.binding?.slot === adm.slot) {
      const occupied = this.occupied(protocol === "r1" ? adm.knock : undefined);
      if (!occupied.has(adm.knock) && occupied.size >= this.s.maxHosts) return { kind: "refuse", status: 503, reason: "slot-full" };
    }

    // Check 9: the switch that refuses new slots (wildcard only, §1.11). Known slots carry on.
    if (this.s.layout === "wildcard" && this.known === undefined) this.known = (await this.p.get<boolean>("known")) === true;
    const markKnown = this.s.layout === "wildcard" && !this.known;
    if (markKnown) {
      if (!this.s.newSlots) return { kind: "refuse", status: 503, reason: "new-slots" };
      await this.p.put("known", true);
      this.known = true;
    }

    const previous = this.binding;
    let rebound = false;
    if (this.s.layout === "single") {
      const bound = this.binding ?? null;
      if (bound?.slot !== adm.slot) {
        if (adm.rebind === null) {
          if (bound !== null) return { kind: "refuse", status: 403, reason: "not-this-relay" };
        } else if ((adm.rebind === "" ? null : adm.rebind) !== (bound?.slot ?? null)) {
          return { kind: "refuse", status: 409, reason: "conflict" };
        }
        const seen = bound !== null && adm.minute === bound.minute ? (bound.nonces ?? []) : [];
        if (bound !== null && (adm.minute < bound.minute || seen.includes(adm.nonce) || seen.length >= MOVES_PER_MINUTE)) {
          return { kind: "refuse", status: 409, reason: "replay" };
        }
        rebound = bound !== null;
        const binding = { slot: adm.slot, minute: adm.minute, nonces: [...seen, adm.nonce] };
        await this.p.put("binding", binding);
        this.binding = binding;
      }
    }
    this.nonces.set(adm.nonce, adm.minute);

    const attachment: ControlA = {
      v: version(protocol),
      protocol,
      role: "control",
      id: randomToken(12),
      at: now,
      slot: adm.slot,
      instance: adm.instance,
      knock: adm.knock,
      sh: adm.secretHash,
      minute: adm.minute,
      nonce: adm.nonce,
    };
    return {
      kind: "accept",
      tags: ["control"],
      attachment,
      abort: async () => {
        this.nonces.delete(adm.nonce);
        if (markKnown) {
          await this.p.put("known", false);
          this.known = false;
        }
        if (this.binding !== previous) {
          await this.p.put("binding", previous);
          this.binding = previous;
        }
      },
      after: (sock) => {
        if (rebound) {
          for (const { s } of this.live()) if (s !== sock) this.shut(s, 4003, "rebound");
        }
        for (const { s, a } of this.controls()) {
          if (s === sock || !replaces(a)) continue;
          if (a.instance === adm.instance) this.shut(s, 1000, "superseded");
          else this.shut(s, 4004, "replaced");
        }
        this.requeueGuests();
        if (protocol === "r2") this.confirm(sock);
        void this.settle();
      },
    };
  }

  async admitGuest(protocol: Protocol = "r1"): Promise<Decision> {
    await this.wake();
    const refusal = this.unavailable();
    if (refusal) return refusal;
    const attachment: GuestA = { v: version(protocol), protocol, role: "guest", id: randomToken(12), at: this.p.now(), state: "new", fwd: 0, ack: 0 };
    return {
      kind: "accept",
      tags: ["guest", "g:" + attachment.id],
      attachment,
      after: (sock) => {
        // Preserve the r1 limit across all of its knocks. A mixed slot also
        // bounds unassigned guests across both paths, before parsing a key.
        const guests = this.guests().filter(({ s, a }) => s !== sock && a.state !== "spliced");
        const oldest = (pool: Guest[]) => pool.sort((x, y) => x.a.at - y.a.at)[0];
        let evicted: Guest | undefined;
        if (protocol === "r1") {
          const legacy = guests.filter(({ a }) => a.protocol === "r1");
          if (legacy.length >= this.s.guestPool) {
            evicted = oldest(legacy.filter(({ a }) => a.state === "new" || a.state === "waiting"));
            if (!evicted) return this.shut(sock, 4001, "full");
            this.shut(evicted.s, 4000, "evicted");
          }
        }
        const unassigned = guests.filter((g) => g !== evicted && g.a.state === "new");
        if (unassigned.length >= this.s.guestPool) this.shut(oldest(unassigned)!.s, 4000, "evicted");
        void this.settle();
      },
    };
  }

  private reservation(token: string): Guest | undefined {
    const now = this.p.now();
    return this.guests().find(({ a }) => a.state === "pairing" && a.token === token && now < (a.tokenAt ?? 0) + this.s.timing.pairMs);
  }

  async claim(token: string | null, protocol: Protocol = "r1"): Promise<Decision> {
    await this.wake();
    const refusal = this.unavailable();
    if (refusal) return refusal;
    this.expireControls(this.p.now());
    const g = token ? this.reservation(token) : undefined;
    const control = g && this.controls().find(({ a }) => a.id === g.a.controlId && a.protocol === protocol && a.knock === g.a.knock);
    if (!control || !g || g.a.controlProtocol !== protocol) return { kind: "refuse", status: 404, reason: "reservation" };
    const attachment: DataA = {
      v: version(protocol), protocol, role: "data", id: randomToken(12), at: this.p.now(), peer: g.a.id, knock: control.a.knock, sh: control.a.sh, fwd: 0, ack: 0,
    };
    // Take the reservation now, in the same step as the check.
    const { token: _t, tokenAt: _ta, controlId: _c, controlProtocol: _p, any: _any, ...rest } = g.a;
    this.save(g.s, { ...rest, state: "spliced", peer: attachment.id });
    return {
      kind: "accept",
      tags: ["data", "d:" + attachment.id],
      attachment,
      abort: async () => {
        this.shut(g.s, 4008, "lost");
        await this.settle();
      },
      after: (sock) => {
        try {
          g.s.send(g.a.protocol === "r2" ? "ready host=" + control.a.knock : "ready");
          sock.send(`ready rate=${this.s.rate} burst=${this.s.burst} cap=${this.s.cap}`);
        } catch {
          // a close event follows
        }
        void this.settle();
      },
    };
  }

  // ---- events ----------------------------------------------------------------------------------

  async message(sock: RelaySocket, msg: string | ArrayBuffer | ArrayBufferView): Promise<void> {
    await this.wake();
    const a = att(sock);
    if (!a || a.gone) return;
    if (this.s.drained) return this.settle();
    if (a.role === "control" && a.protocol === "r2" && this.p.now() - this.lastPing(sock, a) > 2 * this.s.timing.pingMs) return this.settle();
    if (a.role === "control") this.onControl(sock, a, msg);
    else if (a.role === "guest" && a.state !== "spliced") this.onGuest(sock, a, msg);
    else {
      this.onPair(sock, a, msg);
      // A frame on an established pair cannot release a pending seat. Avoid
      // deserializing every other guest per frame while deadlines are in the future.
      if ((this.alarmAt === null || this.alarmAt > this.p.now()) && !att(sock)?.gone) {
        if (!this.expireControls(this.p.now())) return;
      }
    }
    await this.settle();
  }

  private pong(sock: RelaySocket): void {
    this.pings.set(sock, this.p.now());
    try {
      sock.send("pong");
    } catch {
      // closing
    }
  }

  private confirm(sock: RelaySocket): void {
    try {
      sock.send("admitted");
    } catch {
      this.shut(sock, 4008, "lost");
      this.requeueGuests();
    }
  }

  private onControl(sock: RelaySocket, a: ControlA, msg: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof msg !== "string") {
      this.shut(sock, 4006, "binary retry=5");
      this.requeueGuests();
      return;
    }
    if (size(msg) > 256) {
      this.shut(sock, 4006, "size retry=5");
      this.requeueGuests();
      return;
    }
    if (msg === "ping") return this.pong(sock);
    if (msg === "admit?" && a.protocol === "r1") {
      if (!this.unavailable() && this.acceptsSecret(a.sh) && this.controls().some((c) => c.s === sock)) this.confirm(sock);
      return;
    }
    if (msg.startsWith("busy ")) {
      const g = this.reservation(msg.slice(5));
      if (g && g.a.controlId === a.id && g.a.controlProtocol === a.protocol && g.a.knock === a.knock) this.shut(g.s, 4001, "busy");
    }
  }

  private onGuest(sock: RelaySocket, a: GuestA, msg: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof msg !== "string") return this.shut(sock, 4006, "early retry=5");
    const any = a.state === "new" && a.protocol === "r2" && msg.startsWith("open any ");
    if (size(msg) > (any ? 8 + 44 * this.s.maxHosts : 256)) return this.shut(sock, 4006, "size retry=5");
    if (msg === "ping") return this.pong(sock);
    if (a.state !== "new") return;
    if (this.p.now() >= a.at + this.s.timing.knockMs) return this.shut(sock, 4006, "knock retry=5");

    const prefix = a.protocol === "r1" ? "knock " : any ? "open any " : "open ";
    const keys = msg.startsWith(prefix) ? msg.slice(prefix.length).split(" ") : [];
    if (!keys.length || keys.length > (any ? this.s.maxHosts : 1) || new Set(keys).size !== keys.length ||
        keys.some((k) => k.length !== 43 || b64uDecode(k)?.length !== 32)) {
      return this.shut(sock, 4006, "knock retry=5");
    }

    // A candidate list lives only for this message. Commit at most one seat.
    this.expireControls(this.p.now());
    const live = this.liveControls(this.p.now());
    const guests = this.guests();
    let refusal: "pairs" | "full" | undefined;
    for (const knock of keys) {
      const control = live.find((c) => knockEq(knock, c.a.knock));
      if (any && !control) continue;
      if (!control && a.protocol === "r1" && live.length) return this.shut(sock, 4002, "unknown-phone");
      const group = guests.filter((g) => g.a.knock === knock);
      if (any && group.filter((g) => g.a.state === "pairing" || g.a.state === "spliced").length >= this.s.pairs) {
        refusal ??= "pairs";
        continue;
      }
      const pending = group.filter((g) => g.a.state !== "spliced");
      if (pending.length >= this.s.guestPool) {
        const oldest = pending.filter((g) => g.a.state === "waiting").sort((x, y) => x.a.at - y.a.at)[0];
        if (!oldest) {
          refusal = "full";
          continue;
        }
        this.shut(oldest.s, 4000, "evicted");
      }
      if (control) {
        this.save(sock, { ...a, knock, any, state: "checked", controlId: control.a.id, controlProtocol: control.a.protocol });
      } else {
        this.save(sock, { ...a, knock, state: "waiting" });
        try {
          sock.send("waiting");
        } catch {
          // closing
        }
        this.trimWaiting(a);
      }
      return;
    }
    if (refusal) this.shut(sock, 4001, refusal);
    else this.shut(sock, 4000, "offline");
  }

  private onPair(sock: RelaySocket, a: GuestA | DataA, msg: string | ArrayBuffer | ArrayBufferView): void {
    const peer = this.peerOf(a);
    if (!peer) return this.shut(sock, 4008, "lost");
    if (typeof msg === "string") {
      if (msg === "ping") return this.pong(sock);
      const m = ACK_RE.exec(msg);
      if (!m) return this.shutPair(sock, 4006, msg.startsWith("ack ") ? "ack retry=5" : "text retry=5");
      const n = Number(m[1]);
      if (n > a.fwd || n < a.ack + STEP_MIN) return this.shutPair(sock, 4006, "ack retry=5");
      this.save(sock, { ...a, ack: n });
      return;
    }
    const n = msg.byteLength;
    if (n > 65535) return this.shutPair(sock, 4006, "size retry=5");
    // The pair rate (§1.5): the current second and the 9 before it, plus this message, may carry
    // at most rate × 10 s + burst.
    const second = Math.floor(this.p.now() / 1000);
    const w = this.windows.get(a.id) ?? { second, ring: new Array<number>(10).fill(0) };
    const gap = Math.min(10, second - w.second);
    for (let i = 1; i <= gap; i++) w.ring[(w.second + i) % 10] = 0;
    w.second = second;
    const carried = w.ring.reduce((x, y) => x + y, 0);
    if (carried + n > this.s.rate * 10 + this.s.burst) return this.shutPair(sock, 4006, "rate retry=10");
    w.ring[second % 10]! += n;
    this.windows.set(a.id, w);
    const pa = peer.a;
    if (pa.fwd + n - pa.ack > this.s.cap) return this.shutPair(sock, 4006, "backlog retry=5");
    if (this.p.checkBuffered && (peer.s.bufferedAmount ?? 0) > this.s.cap) return this.shutPair(sock, 4006, "backlog retry=5");
    try {
      peer.s.send(msg);
    } catch {
      return this.shutPair(sock, 4008, "lost");
    }
    this.save(peer.s, { ...pa, fwd: pa.fwd + n });
  }

  /** A socket closed (by its far end, or lost: code 1006). */
  async closed(sock: RelaySocket, code: number, reason: string): Promise<void> {
    await this.wake();
    const a = att(sock);
    if (a) this.windows.delete(a.id);
    if (a && !a.gone) {
      this.save(sock, { ...a, gone: true });
      if (a.role === "control") {
        this.requeueGuests();
      } else {
        const peer = this.peerOf(a);
        if (peer) this.shut(peer.s, crossCode(code), code === crossCode(code) ? reasonOf(reason) : "lost");
        if (peer) this.trimWaiting();
      }
    }
    await this.settle();
  }

  async alarm(): Promise<void> {
    await this.wake();
    this.alarmAt = null;
    await this.settle();
  }

  /**
   * Until when this object must stay to refuse a replayed admission (§1.4, check 8): a header is
   * accepted up to a minute after its own, so a nonce matters until the end of that next minute.
   * Null when it remembers none. A platform that drops idle objects itself (Node) keeps one this long.
   */
  replayMemoryUntil(): number | null {
    let last = -Infinity;
    for (const m of this.nonces.values()) last = Math.max(last, m);
    return last === -Infinity ? null : (last + 2) * 60_000;
  }

  /** For /version in the single layout. */
  async bound(): Promise<string | null> {
    await this.wake();
    return this.binding?.slot ?? null;
  }
}
