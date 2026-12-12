// SPDX-License-Identifier: AGPL-3.0-or-later
// One slot's state machine (PROTOCOL.md §1.4–§1.11), written against a platform shaped like a
// hibernating Durable Object: state lives in socket attachments, deadlines in one alarm, and the
// object can be rebuilt from its sockets at any event. The Node build supplies the same shape.

import type { Admission } from "./admit.ts";
import { b64uDecode, equalBytes, randomToken } from "./bytes.ts";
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

const V = 1;

type GuestState = "new" | "waiting" | "checked" | "pairing" | "spliced";

interface Base {
  v: number;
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
  token?: string;
  tokenAt?: number;
  peer?: string;
  /** Binary bytes forwarded to this socket, and its last good receipt. */
  fwd: number;
  ack: number;
}
export interface DataA extends Base {
  role: "data";
  peer: string;
  sh: string | null;
  fwd: number;
  ack: number;
}
export type Attachment = ControlA | GuestA | DataA;

/** What a shell does with an upgrade the slot has decided. */
export type Decision =
  | { kind: "accept"; tags: string[]; attachment: Attachment; after: (s: RelaySocket) => void }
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
  private openTokens: number;
  private openAt: number;
  private binding: Binding | null | undefined = undefined;
  /** Whether a host was ever admitted on this slot: kept, and written once (§1.11, new slots). Read
   *  only when a host comes, so the slot's other wakes cost no storage read. */
  private known: boolean | undefined = undefined;

  constructor(platform: Platform, settings: Settings) {
    this.p = platform;
    this.s = settings;
    this.openTokens = settings.openBurst;
    this.openAt = platform.now();
  }

  // ---- lookups -------------------------------------------------------------------------------

  private live(tag?: string): { s: RelaySocket; a: Attachment }[] {
    const out: { s: RelaySocket; a: Attachment }[] = [];
    for (const s of this.p.sockets(tag)) {
      const a = att(s);
      if (a && a.v === V && !a.gone) out.push({ s, a });
    }
    return out;
  }

  private control(): { s: RelaySocket; a: ControlA } | null {
    const all = this.live("control") as { s: RelaySocket; a: ControlA }[];
    if (!all.length) return null;
    return all.reduce((x, y) => (y.a.at > x.a.at ? y : x));
  }

  private guests(): { s: RelaySocket; a: GuestA }[] {
    return this.live("guest") as { s: RelaySocket; a: GuestA }[];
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
  }

  // ---- once per wake ---------------------------------------------------------------------------

  /** The first event after the object starts: rebuild from attachments (§1.4, §1.11). */
  private async wake(): Promise<void> {
    if (this.woke) return;
    this.woke = true;
    this.alarmAt = await this.p.getAlarm();
    if (this.s.layout === "single") this.binding = (await this.p.get<Binding | null>("binding")) ?? null;
    // A slot the operator denied since these sockets came (`DENY_SLOTS`, §1.12). The object can't
    // name itself, but a control socket names its slot; first, so no other check closes it before
    // it's read. Without one, the front's `deny()` tells it.
    if (this.s.layout === "wildcard" && (this.live("control") as { a: ControlA }[]).some(({ a }) => this.s.deniedSlots.has(a.slot))) {
      this.turnAway();
      return;
    }
    for (const s of this.p.sockets()) {
      const a = att(s);
      if (!a || a.v !== V) {
        this.shut(s, 4008, "lost");
        continue;
      }
      if (a.gone) continue;
      if (this.s.mode === "owner" && (a.role === "control" || a.role === "data") && a.sh !== this.s.secretHash) {
        if (a.role === "control") this.shut(s, 4003, "secret");
        else this.shutPair(s, 4003, "secret", 4000, "offline");
      }
    }
    // A spliced socket whose other half is gone.
    for (const { s, a } of this.live()) {
      if ((a.role === "data" || (a.role === "guest" && a.state === "spliced")) && !this.peerOf(a)) this.shut(s, 4008, "lost");
    }
    // A changed secret can retire a control here. Older attachments without an owner must
    // also go through the knock check again. Under drain, settle() closes them all 4007 instead.
    if (!this.s.drained) this.requeueGuests(this.control()?.a.id);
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
    let control = this.control();
    if (control && now - this.lastPing(control.s, control.a) > 2 * t.pingMs) {
      this.shut(control.s, 4008, "heartbeat");
      this.requeueGuests();
      control = null;
    }
    const live = control && now - this.lastPing(control.s, control.a) <= 1.5 * t.pingMs ? control : null;
    let next: number | null = null;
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
      }
      if (a.state === "waiting" && live) {
        if (knockEq(a.knock ?? "", live.a.knock)) this.save(s, { ...a, state: "checked", controlId: live.a.id });
        else this.shut(s, 4002, "unknown-phone");
      } else if (a.state === "pairing") {
        if (now >= (a.tokenAt ?? 0) + t.pairMs) this.shut(s, 4001, "timeout");
        else soon((a.tokenAt ?? 0) + t.pairMs);
      }
    }

    if (live) {
      const turn = this.pump(live, now);
      if (turn !== null) soon(turn);
    }
    // A control socket that isn't live, with guests queued: look again, since its recovery
    // (auto-answered pings) brings no event (design §3).
    if (control && this.guests().some(({ a }) => a.state === "waiting" || a.state === "checked")) soon(now + t.pollMs);
    await this.reschedule(next);
  }

  /** Move checked guests to pairing at the open rate. Returns when the next turn comes, if one waits. */
  private pump(control: { s: RelaySocket; a: ControlA }, now: number): number | null {
    const refill = ((now - this.openAt) / 1000) * this.s.openRate;
    this.openTokens = Math.min(this.s.openBurst, this.openTokens + refill);
    this.openAt = now;
    const gs = this.guests();
    let reserved = gs.filter(({ a }) => a.state === "pairing").length;
    let paired = gs.filter(({ a }) => a.state === "spliced").length;
    const queue = gs.filter(({ a }) => a.state === "checked" && a.controlId === control.a.id).sort((x, y) => x.a.at - y.a.at);
    for (const { s, a } of queue) {
      if (reserved >= this.s.reservations) return null; // a reservation ending is an event
      if (reserved + paired >= this.s.pairs) {
        this.shut(s, 4001, "pairs");
        continue;
      }
      // Refills and spends leave the bucket a hair under a whole token (0.9999999999999976):
      // that counts as one, or the next turn would come a fraction of a millisecond away.
      if (this.openTokens < 1 - 1e-9) return now + ((1 - this.openTokens) / this.s.openRate) * 1000;
      this.openTokens -= 1;
      const token = randomToken();
      this.save(s, { ...a, state: "pairing", token, tokenAt: now });
      try {
        control.s.send("open " + token);
      } catch {
        // its close event follows
      }
      reserved++;
    }
    return null;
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
  private requeueGuests(currentId?: string): void {
    for (const { s, a } of this.guests()) {
      if (currentId && a.controlId === currentId) continue;
      if (a.state === "checked" || a.state === "pairing") {
        const { token: _t, tokenAt: _ta, controlId: _c, ...rest } = a;
        this.save(s, { ...rest, state: "waiting", at: this.p.now() });
        try {
          s.send("waiting");
        } catch {
          // closing
        }
      }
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
   * request to the slot under /r1/, so a quiet slot (pings the platform answers, a pair with no
   * traffic) and one with no control socket hear it too.
   */
  async deny(): Promise<void> {
    await this.wake();
    this.turnAway();
  }

  // ---- upgrades --------------------------------------------------------------------------------

  async admitHost(adm: Admission): Promise<Decision> {
    await this.wake();
    // A front still on settings from before the deny (they mix for a while during a deploy).
    if (this.denied) return { kind: "refuse", status: 403, reason: "denied" };
    const now = this.p.now();
    const minute = Math.floor(now / 60000);
    for (const [n, m] of this.nonces) if (m < minute - 1) this.nonces.delete(n);
    if (this.nonces.has(adm.nonce)) return { kind: "refuse", status: 409, reason: "replay" };
    // Survives hibernation: the current control socket remembers the admission it came in on.
    for (const { a } of this.live("control") as { s: RelaySocket; a: ControlA }[]) {
      if (a.instance === adm.instance && (a.nonce === adm.nonce || adm.minute < a.minute)) {
        return { kind: "refuse", status: 409, reason: "replay" };
      }
    }

    // Check 9: the switch that refuses new slots (wildcard only, §1.11). Known slots carry on.
    if (this.s.layout === "wildcard" && this.known === undefined) this.known = (await this.p.get<boolean>("known")) === true;
    if (this.s.layout === "wildcard" && !this.known) {
      if (!this.s.newSlots) return { kind: "refuse", status: 503, reason: "new-slots" };
      this.known = true;
      await this.p.put("known", true);
    }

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
        this.binding = { slot: adm.slot, minute: adm.minute, nonces: [...seen, adm.nonce] };
        await this.p.put("binding", this.binding);
      }
    }
    this.nonces.set(adm.nonce, adm.minute);

    const attachment: ControlA = {
      v: V,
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
      after: (sock) => {
        if (rebound) {
          for (const { s } of this.live()) if (s !== sock) this.shut(s, 4003, "rebound");
        }
        for (const { s, a } of this.live("control") as { s: RelaySocket; a: ControlA }[]) {
          if (s === sock) continue;
          if (a.instance === adm.instance) this.shut(s, 1000, "superseded");
          else this.shut(s, 4004, "replaced");
        }
        this.requeueGuests(attachment.id);
        void this.settle();
      },
    };
  }

  async admitGuest(): Promise<Decision> {
    await this.wake();
    if (this.denied) return { kind: "refuse", status: 403, reason: "denied" };
    const attachment: GuestA = { v: V, role: "guest", id: randomToken(12), at: this.p.now(), state: "new", fwd: 0, ack: 0 };
    return {
      kind: "accept",
      tags: ["guest", "g:" + attachment.id],
      attachment,
      after: (sock) => {
        const pool = this.guests().filter(({ s, a }) => s !== sock && a.state !== "spliced");
        if (pool.length >= this.s.guestPool) {
          const unchecked = pool.filter(({ a }) => a.state === "new" || a.state === "waiting").sort((x, y) => x.a.at - y.a.at);
          if (unchecked[0]) this.shut(unchecked[0].s, 4000, "evicted");
          else {
            this.shut(sock, 4001, "full");
            return;
          }
        }
        void this.settle();
      },
    };
  }

  private reservation(control: ControlA, token: string): { s: RelaySocket; a: GuestA } | undefined {
    const now = this.p.now();
    return this.guests().find(
      ({ a }) => a.state === "pairing" && a.controlId === control.id && a.token === token && now < (a.tokenAt ?? 0) + this.s.timing.pairMs,
    );
  }

  async claim(token: string | null): Promise<Decision> {
    await this.wake();
    if (this.denied) return { kind: "refuse", status: 403, reason: "denied" };
    const control = this.control();
    const g = control && token ? this.reservation(control.a, token) : undefined;
    if (!control || !g) return { kind: "refuse", status: 404, reason: "reservation" };
    const attachment: DataA = { v: V, role: "data", id: randomToken(12), at: this.p.now(), peer: g.a.id, sh: control.a.sh, fwd: 0, ack: 0 };
    // Take the reservation now, in the same step as the check.
    const { token: _t, tokenAt: _ta, controlId: _c, ...rest } = g.a;
    this.save(g.s, { ...rest, state: "spliced", peer: attachment.id });
    return {
      kind: "accept",
      tags: ["data", "d:" + attachment.id],
      attachment,
      after: (sock) => {
        try {
          g.s.send("ready");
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
    if (a.role === "control") this.onControl(sock, a, msg);
    else if (a.role === "guest" && a.state !== "spliced") this.onGuest(sock, a, msg);
    else this.onPair(sock, a as GuestA | DataA, msg);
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
    if (msg.startsWith("busy ")) {
      const g = this.reservation(a, msg.slice(5));
      if (g) this.shut(g.s, 4001, "busy");
    }
  }

  private onGuest(sock: RelaySocket, a: GuestA, msg: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof msg !== "string") return this.shut(sock, 4006, "early retry=5");
    if (size(msg) > 256) return this.shut(sock, 4006, "size retry=5");
    // `ping` is answered at any time (Cloudflare's auto-response would anyway): never a first message.
    if (msg === "ping") return this.pong(sock);
    if (a.state === "new") {
      const k = msg.startsWith("knock ") ? b64uDecode(msg.slice(6)) : null;
      if (!k || k.length !== 32) return this.shut(sock, 4006, "knock retry=5");
      const knock = msg.slice(6);
      const control = this.control();
      const now = this.p.now();
      const live = control && now - this.lastPing(control.s, control.a) <= 1.5 * this.s.timing.pingMs ? control : null;
      if (live) {
        if (!knockEq(knock, live.a.knock)) return this.shut(sock, 4002, "unknown-phone");
        this.save(sock, { ...a, knock, state: "checked", controlId: live.a.id });
        return;
      }
      const waiting = this.guests().filter(({ s, a: ga }) => s !== sock && ga.state === "waiting");
      if (waiting.length >= this.s.waitingMax) {
        const oldest = waiting.sort((x, y) => x.a.at - y.a.at)[0]!;
        this.shut(oldest.s, 4000, "evicted");
      }
      this.save(sock, { ...a, knock, state: "waiting" });
      try {
        sock.send("waiting");
      } catch {
        // closing
      }
      return;
    }
    // other text before the splice is ignored (room for additive messages)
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
    if (a && !a.gone) {
      this.save(sock, { ...a, gone: true });
      if (a.role === "control") {
        if (!this.control()) this.requeueGuests();
      } else {
        const peer = this.peerOf(a);
        if (peer) this.shut(peer.s, crossCode(code), code === crossCode(code) ? reasonOf(reason) : "lost");
        this.windows.delete(a.id);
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
