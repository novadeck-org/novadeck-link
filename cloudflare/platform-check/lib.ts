// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared by the platform checks: a slot with its keys, sockets that speak v1 (admission, knock,
// receipts), pairs, an echo probe, a frozen-peer valve, and the deployer that runs the checks'
// deploys. Patterns follow contract-tests/scripts/smoke.ts.
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { admitHeader, b64u, knockOf, minuteNow, newSlotKey, slotOf, type SlotKey } from "../../contract-tests/src/v1.ts";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const MiB = 1024 * 1024;
export const now = (): string => new Date().toISOString().slice(11, 23);
export const log = (...a: unknown[]): void => console.error(now(), ...a);

export class Fail extends Error {}
export function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Fail(msg);
}

/** Where the relay is and how a check reaches it. */
export interface Target {
  /** `https://{slot}.example.net`: a template with one `{slot}`. */
  template: string;
  /** host:port to dial instead of the origin's own (local runs); the Host header stays the slot's. */
  connect: string | null;
}

export interface Flags {
  get(name: string): string | undefined;
  num(name: string, fallback: number): number;
  has(name: string): boolean;
}

export interface Ctx {
  target: Target;
  flags: Flags;
  deployer: Deployer | null;
  /** True for a run against `wrangler dev`: checks accept a reset (1006) where a deploy would do something finer. */
  local: boolean;
  step<T>(name: string, f: () => Promise<T>): Promise<T>;
  /** A plain fact for the report. */
  note(name: string, value: unknown): void;
}

export interface Reply {
  status: number;
  headers: Record<string, unknown>;
  body: string;
}

/** A frozen peer: a TCP forwarder that can stop reading and writing without closing anything. */
export class Valve {
  readonly server: Server;
  port = 0;
  private pairs: [Socket, Socket][] = [];
  frozen = false;
  readonly upstreamHost: string;
  readonly upstreamPort: number;
  constructor(upstreamHost: string, upstreamPort: number) {
    this.upstreamHost = upstreamHost;
    this.upstreamPort = upstreamPort;
    this.server = createServer((c) => {
      const u = netConnect(this.upstreamPort, this.upstreamHost);
      this.pairs.push([c, u]);
      c.pipe(u);
      u.pipe(c);
      c.on("error", () => u.destroy());
      u.on("error", () => c.destroy());
      c.on("close", () => u.destroy());
      u.on("close", () => c.destroy());
      if (this.frozen) this.freeze();
    });
  }
  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as { port: number }).port;
  }
  /** Neither end is read or written again; no FIN or RST is sent. The kernel still ACKs what it holds. */
  freeze(): void {
    this.frozen = true;
    for (const [c, u] of this.pairs) {
      c.unpipe(u);
      u.unpipe(c);
      c.pause();
      u.pause();
    }
  }
  close(): void {
    for (const [c, u] of this.pairs) {
      c.destroy();
      u.destroy();
    }
    this.server.close();
  }
}

/** A valve onto the relay this target names, for freezing one peer. */
export async function valveFor(target: Target): Promise<Valve> {
  const u = new URL(target.connect ? `http://${target.connect}` : target.template.replace("{slot}", "x"));
  const secure = !target.connect && new URL(target.template.replace("{slot}", "x")).protocol === "https:";
  const v = new Valve(u.hostname, Number(u.port) || (secure ? 443 : 80));
  await v.listen();
  return v;
}

/** One throwaway slot: its keys, origin and the plain HTTP reads. */
export class Slot {
  readonly key: SlotKey = newSlotKey();
  readonly id: string = slotOf(this.key.publicKey);
  readonly hostKey: Buffer = randomBytes(32);
  readonly knock: Buffer = knockOf(this.hostKey);
  readonly origin: string;
  readonly url: URL;
  readonly httpTarget: string;
  readonly wsBase: string;
  /** Owner mode: the secret hosts admit with. */
  secret: string | undefined;
  readonly target: Target;
  constructor(target: Target, secret?: string) {
    this.target = target;
    this.secret = secret;
    this.origin = target.template.replace("{slot}", this.id);
    this.url = new URL(this.origin);
    this.httpTarget = target.connect ? `${this.url.protocol}//${target.connect}` : this.origin;
    this.wsBase = this.httpTarget.replace(/^http/, "ws");
  }
  get(path: string): Promise<Reply> {
    const t = new URL(path, this.httpTarget);
    const req = (t.protocol === "https:" ? httpsRequest : httpRequest)(t, { headers: { host: this.url.host } });
    return new Promise((resolve, reject) => {
      req.on("response", (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
      req.end();
    });
  }
  async version(): Promise<Record<string, unknown>> {
    const r = await this.get("/version");
    expect(r.status === 200, `/version ${r.status} ${r.body.slice(0, 200)}`);
    return JSON.parse(r.body) as Record<string, unknown>;
  }
  /** A host's control socket, not yet opened (await .opened). */
  host(o: SockOpts & { instance?: Buffer; secret?: string | null } = {}): Sock {
    const secret = o.secret === null ? undefined : (o.secret ?? this.secret);
    const header = admitHeader({ key: this.key, origin: this.origin, minute: minuteNow(), knock: this.knock, instance: o.instance, secret }).header;
    return new Sock(this, "/v1/host", { ...o, headers: { ...o.headers, "novadeck-tunnel-admit": header } });
  }
  guest(o: SockOpts = {}): Sock {
    return new Sock(this, "/v1/guest", o);
  }
  data(token: string, o: SockOpts = {}): Sock {
    return new Sock(this, "/v1/data", { ...o, headers: { ...o.headers, "novadeck-tunnel-pair": token } });
  }
  /** An admitted host that answers `ping`. */
  async hostUp(o: SockOpts & { instance?: Buffer; secret?: string | null } = {}): Promise<Sock> {
    const h = this.host(o);
    await h.opened;
    expect((await h.text()) === "admitted", "host was not admitted");
    h.ws.send("ping");
    const r = await h.text();
    expect(r === "pong", "host got " + r);
    return h;
  }
}

export interface SockOpts {
  headers?: Record<string, string>;
  /** End the TCP this long after the close handshake, as browsers do (PROTOCOL §1.13). */
  closeTimeout?: number;
  /** honest (default): `ack <n>` per 256 KiB boundary crossed, as §1.7 says. none: never. */
  ack?: "honest" | "none";
  /** Dial through a valve, so the check can freeze this peer. */
  via?: Valve;
}

export class Sock {
  readonly ws: WebSocket;
  readonly inbox: string[] = [];
  readonly binary = new Set<(d: Buffer) => void>();
  received = 0;
  sent = 0;
  closeAt = 0;
  closeFrame: { code: number; reason: string } | null = null;
  info: { code: number; reason: string; at: number } | null = null;
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string; at: number }>;
  private waiters: (() => void)[] = [];
  ackMode: "honest" | "none";
  constructor(slot: Slot, path: string, o: SockOpts = {}) {
    this.ackMode = o.ack ?? "honest";
    const opts: Record<string, unknown> = { headers: { host: slot.url.host, ...o.headers }, perMessageDeflate: false, closeTimeout: o.closeTimeout ?? 2000 };
    if (o.via) {
      const via = o.via;
      const secure = slot.url.protocol === "https:";
      opts.createConnection = () => (secure ? tlsConnect({ host: "127.0.0.1", port: via.port, servername: slot.url.hostname }) : netConnect(via.port, "127.0.0.1"));
    }
    this.ws = new WebSocket(slot.wsBase + path, opts as ConstructorParameters<typeof WebSocket>[2]);
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("unexpected-response", (_q, res) => reject(new Error(`refused ${res.statusCode} ${res.headers["novadeck-tunnel-reason"] ?? ""}`.trim())));
      this.ws.once("error", reject);
    });
    this.opened.catch(() => {});
    this.closed = new Promise((resolve) =>
      this.ws.once("close", (code, reason) => {
        this.info = { code, reason: reason.toString(), at: Date.now() };
        resolve(this.info);
      }),
    );
    this.ws.on("message", (d: Buffer, binary: boolean) => {
      if (binary) {
        const before = Math.floor(this.received / 262144);
        this.received += d.length;
        if (this.ackMode === "honest" && Math.floor(this.received / 262144) > before) this.ws.send("ack " + this.received);
        for (const f of this.binary) f(d);
        return;
      }
      this.inbox.push(d.toString());
      for (const w of this.waiters.splice(0)) w();
    });
    this.opened.then(
      () => {
        const r = (this.ws as unknown as { _receiver?: { on(e: string, f: (code: number, r: Buffer) => void): void } })._receiver;
        r?.on("conclude", (code: number, reason: Buffer) => {
          this.closeAt = Date.now();
          this.closeFrame = { code, reason: reason.toString() };
        });
      },
      () => {},
    );
  }
  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }
  async text(ms = 10_000): Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      if (this.inbox.length) return this.inbox.shift()!;
      if (Date.now() > end) throw new Error("no text within " + ms + " ms");
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 100);
      });
    }
  }
  send(d: string | Buffer): void {
    if (typeof d !== "string") this.sent += d.length;
    this.ws.send(d);
  }
  pause(): void {
    this.ws.pause();
  }
  resume(): void {
    this.ws.resume();
  }
  /** Drop the connection with no close frame (the peer sees 1006). */
  vanish(): void {
    this.ws.terminate();
  }
  /** The close, or null if there's none within `ms`. */
  async closedWithin(ms: number): Promise<{ code: number; reason: string; at: number } | null> {
    return Promise.race([this.closed, sleep(ms).then(() => null)]);
  }
}

/** A spliced pair on a slot's host: the guest and its data socket. */
export async function splice(slot: Slot, host: Sock, o: { guest?: SockOpts; data?: SockOpts } = {}): Promise<{ guest: Sock; data: Sock }> {
  const guest = slot.guest(o.guest);
  await guest.opened;
  guest.send("open " + b64u(slot.knock));
  let openMsg = await host.text(20_000);
  while (!openMsg.startsWith("open ")) openMsg = await host.text(20_000);
  const data = slot.data(openMsg.slice(5), o.data);
  await data.opened;
  const ready = await data.text();
  expect(/^ready rate=\d+ burst=\d+ cap=\d+/.test(ready), "data got " + ready);
  const g = await guest.text();
  expect(g === "ready host=" + b64u(slot.knock), "guest got " + g);
  return { guest, data };
}

/** A pair that echoes: the data side sends back what the guest sends, and round trips are timed. */
export class Live {
  readonly slot: Slot;
  readonly host: Sock;
  readonly guest: Sock;
  readonly data: Sock;
  private beat: NodeJS.Timeout | null = null;
  readonly rtts: number[] = [];
  private seq = 0;
  constructor(slot: Slot, host: Sock, guest: Sock, data: Sock) {
    this.slot = slot;
    this.host = host;
    this.guest = guest;
    this.data = data;
    data.binary.add((d) => data.open && data.ws.send(d));
  }
  static async open(slot: Slot, host?: Sock, o: { guest?: SockOpts; data?: SockOpts } = {}): Promise<Live> {
    const h = host ?? (await slot.hostUp());
    const { guest, data } = await splice(slot, h, o);
    return new Live(slot, h, guest, data);
  }
  /** One guest -> data -> guest round trip in ms; throws on timeout. */
  rtt(timeout = 5000): Promise<number> {
    const id = ++this.seq;
    const buf = Buffer.alloc(64);
    buf.writeUInt32BE(id, 0);
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      const f = (d: Buffer) => {
        if (d.length >= 4 && d.readUInt32BE(0) === id) {
          this.guest.binary.delete(f);
          clearTimeout(tm);
          const ms = Date.now() - t0;
          this.rtts.push(ms);
          resolve(ms);
        }
      };
      const tm = setTimeout(() => {
        this.guest.binary.delete(f);
        reject(new Error("echo timeout"));
      }, timeout);
      this.guest.binary.add(f);
      if (!this.guest.open) {
        clearTimeout(tm);
        reject(new Error("guest closed"));
        return;
      }
      this.guest.send(buf);
    });
  }
  /** Steady traffic so the object never idles: an echo round trip every `ms`. */
  busy(ms = 250): void {
    this.beat = setInterval(() => {
      if (this.guest.open) this.rtt(20_000).catch(() => {});
    }, ms);
  }
  quiet(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
  }
  get alive(): boolean {
    return this.guest.open && this.data.open;
  }
  /** How the three sockets ended, if they did. */
  ends(): Record<string, { code: number; reason: string } | null> {
    const f = (s: Sock) => (s.info ? { code: s.info.code, reason: s.info.reason } : null);
    return { host: f(this.host), guest: f(this.guest), data: f(this.data) };
  }
  stop(): void {
    this.quiet();
    for (const s of [this.guest, this.data, this.host]) if (s.ws.readyState <= 1) s.vanish();
  }
}

export function stats(xs: number[]): { n: number; p50: number; p95: number; max: number } {
  if (!xs.length) return { n: 0, p50: 0, p95: 0, max: 0 };
  const s = xs.slice().sort((a, b) => a - b);
  return { n: s.length, p50: s[Math.floor(s.length / 2)]!, p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!, max: s[s.length - 1]! };
}

/** Send `bytes` of 65,535-byte messages through `from`, at most `mibPerSec`, honouring its socket buffer. */
export async function push(from: Sock, bytes: number, mibPerSec = 4, stop?: () => boolean): Promise<number> {
  const chunk = randomBytes(65535);
  const t0 = Date.now();
  let sent = 0;
  while (sent < bytes && from.open && !stop?.()) {
    from.send(chunk);
    sent += chunk.length;
    while (from.ws.bufferedAmount > 512 * 1024 && from.open) await sleep(5);
    const due = (sent / (mibPerSec * MiB)) * 1000 - (Date.now() - t0);
    if (due > 5) await sleep(due);
  }
  return sent;
}

/** Wait until `f` is true, polling; false on the deadline. */
export async function until(f: () => boolean | Promise<boolean>, ms: number, every = 250): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return true;
    await sleep(every);
  }
  return f();
}

/**
 * Runs the checks' deploys. The command is `bash scripts/deploy.sh <env-file>` on a real
 * deployment, or `node scripts/local-deployer.ts ...` for a dry run under `wrangler dev`.
 * Actions: up, rollback, secret (the value on stdin), down.
 */
export class Deployer {
  readonly cmd: string[];
  constructor(cmd: string[]) {
    this.cmd = cmd;
  }
  run(action: string, args: string[] = [], stdin?: string): Promise<{ startedAt: number; endedAt: number; out: string }> {
    const startedAt = Date.now();
    const [bin, ...rest] = this.cmd;
    return new Promise((resolve, reject) => {
      const child = spawn(bin!, [...rest, action, ...args], { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve({ startedAt, endedAt: Date.now(), out }) : reject(new Error(`deployer ${action} exited ${code}\n${out.slice(-1500)}`))));
      child.stdin.end(stdin ?? "");
    });
  }
}

/** Poll the front's /version until it shows `commit`. Returns ms since `since`, or null. */
export async function frontShows(slot: Slot, commit: string, since: number, ms = 180_000): Promise<number | null> {
  const ok = await until(async () => {
    try {
      return (await slot.version()).commit === commit;
    } catch {
      return false;
    }
  }, ms, 1000);
  return ok ? Date.now() - since : null;
}

export const randomCommit = (tag: string): string => `pc-${tag}-${randomBytes(3).toString("hex")}`;

/**
 * An expectation about the platform's behaviour. On a real deployment it fails the step. Under
 * `wrangler dev` (--local), where every deploy resets every socket, it's recorded as a fact instead.
 */
export function platform(ctx: Ctx, cond: unknown, msg: string): void {
  if (cond) return;
  if (ctx.local) ctx.note("local: not meaningful under wrangler dev", msg);
  else throw new Fail(msg);
}

/** When a socket's close landed, the earliest of a pair's three sockets. */
export function firstEnd(...socks: Sock[]): number | null {
  const ats = socks.map((s) => s.info?.at ?? 0).filter((x) => x > 0);
  return ats.length ? Math.min(...ats) : null;
}

export function mustDeployer(ctx: Ctx): Deployer {
  if (!ctx.deployer) throw new Fail("this check deploys in the middle: pass --env-file <file> (a disposable deployment) or --deployer '<command>'");
  return ctx.deployer;
}

/** A slot's knock as the guest sends it: base64url of its 32 bytes. */
export const b64uKnock = (s: Slot): string => b64u(s.knock);

/**
 * How long to leave a pair idle so its object really hibernates (about 15 s with no events).
 * Probe a pair BEFORE this wait, never after it: a probe is an event and wakes the object.
 */
export function hibernateWaitMs(ctx: Ctx): number {
  const s = ctx.flags.num("hibernate-wait", 20);
  expect(ctx.local || s >= 15, `--hibernate-wait ${s}: an object needs about 15 s idle to hibernate; use 15 or more`);
  return s * 1000;
}
