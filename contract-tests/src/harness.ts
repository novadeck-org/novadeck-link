// SPDX-License-Identifier: AGPL-3.0-or-later
// The suite's view of a relay: start one with settings, talk to it as host and guest. Black box:
// only HTTP and WebSockets, no imports from the builds.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { admitHeader, b64u, ed25519FromSeed, knockOf, minuteNow, newSlotKey, slotOf } from "./r1.ts";
import { randomBytes } from "node:crypto";

export const DOMAIN = "novadeck.link";
export const TARGET = process.env.RELAY_TARGET ?? "node";
/** Ordinary contract cases exercise a configured relay. Omit only in explicit absence tests. */
export const TEST_POLICY = JSON.stringify({ format: 1, revision: 1, mode: "any", keys: [], floor: "0.0.0", revoked: [] }) + "\n";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export interface Relay {
  port: number;
  env: Record<string, string>;
  stop(): Promise<void>;
  restart(env?: Record<string, string>): Promise<void>;
}

/** Start a relay with these settings (PROTOCOL.md §1.12). */
export async function startRelay(env: Record<string, string>, stateDir?: string, options: { policy?: string | null } = {}): Promise<Relay> {
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), "relay-state-"));
  let child: ChildProcess | null = null;
  let port = 0;
  const launch = async (requested: Record<string, string>) => {
    const e = options.policy === null ? requested : { RELAY_POLICY: options.policy ?? TEST_POLICY, ...requested };
    if (TARGET === "cloudflare") {
      const { launchWrangler } = await import("./wrangler.ts");
      const r = await launchWrangler(e, dir);
      child = r.child;
      port = r.port;
      return;
    }
    const c = spawn(process.execPath, ["node/src/main.ts"], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", PORT: String(port || 0), STATE_DIR: dir, ...e },
      stdio: ["ignore", "pipe", "inherit"],
    });
    child = c;
    port = await new Promise<number>((resolve, reject) => {
      let out = "";
      c.stdout!.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /listening on (\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
      c.on("exit", (code) => reject(new Error("relay exited " + code)));
    });
  };
  const kill = async () => {
    const c = child as ChildProcess | null;
    if (!c || c.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      c.on("exit", () => resolve());
      c.kill("SIGTERM");
    });
  };
  await launch(env);
  const relay: Relay = {
    get port() {
      return port;
    },
    env,
    stop: kill,
    restart: async (e) => {
      await kill();
      if (e) relay.env = e;
      await launch(relay.env);
    },
  };
  return relay;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface HttpAnswer {
  status: number;
  headers: Headers;
  text: string;
}

export async function get(relay: Relay, host: string, path: string): Promise<HttpAnswer> {
  const res = await fetchWithHost(relay, host, path);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function fetchWithHost(relay: Relay, host: string, path: string): Promise<Response> {
  // fetch() won't set Host; use http.request.
  const http = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: relay.port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") h.set(k, v);
        resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: h }));
      });
    });
    req.on("error", reject);
    req.end();
  });
}

export type Msg = string | Buffer;

/** A WebSocket with an inbox: await messages, the close, or the upgrade's refusal. */
export class Sock {
  readonly ws: WebSocket;
  private inbox: Msg[] = [];
  private waiters: ((m: Msg) => void)[] = [];
  readonly opened: Promise<void>;
  /** Resolves with the HTTP refusal, if the upgrade was refused. */
  readonly refused: Promise<{ status: number; reason: string; time: number }>;
  readonly closed: Promise<{ code: number; reason: string }>;
  received = 0;
  constructor(relay: Relay, host: string, path: string, headers: Record<string, string> = {}) {
    // closeTimeout: end the TCP connection 2 s after the closing handshake, as browsers do. A relay
    // on Cloudflare can leave a closed hibernatable socket's connection open until the object next
    // sleeps (~10 s, seen under wrangler dev); the close frame itself arrives at once.
    this.ws = new WebSocket(`ws://127.0.0.1:${relay.port}${path}`, {
      headers: { host, ...headers },
      perMessageDeflate: false,
      closeTimeout: 2000,
    } as ConstructorParameters<typeof WebSocket>[2]);
    let refuse!: (r: { status: number; reason: string; time: number }) => void;
    this.refused = new Promise((r) => (refuse = r));
    this.opened = new Promise((resolve, reject) => {
      this.ws.on("open", () => resolve());
      this.ws.on("unexpected-response", (_req, res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => {
          refuse({ status: res.statusCode ?? 0, reason: body, time: Number(res.headers["novadeck-tunnel-time"]) });
          reject(new Error(`refused ${res.statusCode} ${body}`));
        });
      });
      this.ws.on("error", (e) => reject(e));
    });
    this.opened.catch(() => {});
    this.closed = new Promise((resolve) => this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    this.ws.on("message", (data: Buffer, isBinary: boolean) => {
      const m: Msg = isBinary ? data : data.toString();
      if (isBinary) this.received += data.length;
      const w = this.waiters.shift();
      if (w) w(m);
      else this.inbox.push(m);
    });
  }
  next(timeoutMs = 5000): Promise<Msg> {
    const m = this.inbox.shift();
    if (m !== undefined) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        reject(new Error("no message within " + timeoutMs + " ms"));
      }, timeoutMs);
      const done = (x: Msg) => {
        clearTimeout(t);
        resolve(x);
      };
      this.waiters.push(done);
    });
  }
  /** Next text message, skipping `pong`, within one deadline: a host's own pings (every second)
   *  must not keep restarting the wait, or a missing message would hang the test. */
  async text(timeoutMs = 5000): Promise<string> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const left = end - Date.now();
      if (left <= 0) throw new Error("no text message within " + timeoutMs + " ms");
      const m = await this.next(left).catch(() => Promise.reject(new Error("no text message within " + timeoutMs + " ms")));
      if (typeof m === "string" && m !== "pong") return m;
      if (typeof m !== "string") throw new Error("expected text, got binary");
    }
  }
  pending(): Msg[] {
    return [...this.inbox];
  }
  send(m: string | Buffer): void {
    this.ws.send(m);
  }
  close(code?: number, reason?: string): void {
    this.ws.close(code, reason);
  }
  terminate(): void {
    this.ws.terminate();
  }
  async closedWithin(ms = 5000): Promise<{ code: number; reason: string }> {
    return Promise.race([this.closed, sleep(ms).then(() => Promise.reject(new Error("not closed within " + ms + " ms")))]);
  }
}

export interface Computer {
  key: ReturnType<typeof newSlotKey>;
  hostKey: Buffer;
  slot: string;
  knock: Buffer;
  instance: Buffer;
}

export function computer(seed?: number): Computer {
  const key = seed === undefined ? newSlotKey() : ed25519FromSeed(Buffer.alloc(32, seed));
  const hostKey = randomBytes(32);
  return { key, hostKey, slot: slotOf(key.publicKey), knock: knockOf(hostKey), instance: randomBytes(16) };
}

export const hostName = (c: Computer | string) => `${typeof c === "string" ? c : c.slot}.${DOMAIN}`;
export const originOf = (c: Computer) => `https://${hostName(c)}`;

export type Protocol = "r1" | "r2";

export interface AdmitOptions {
  protocol?: Protocol;
  host?: string;
  origin?: string;
  minute?: number;
  nonce?: Buffer;
  instance?: Buffer;
  secret?: string;
  rebind?: string | null;
  header?: string;
  /** Ping interval; 0 = never. */
  pingMs?: number;
}

/** A host's control socket. Pings on its own unless told not to. */
export class Host extends Sock {
  private timer: NodeJS.Timeout | null = null;
  constructor(relay: Relay, c: Computer, o: AdmitOptions = {}) {
    const header =
      o.header ??
      admitHeader({
        key: c.key,
        format: o.protocol === "r2" ? 2 : 1,
        origin: o.origin ?? originOf(c),
        minute: o.minute ?? minuteNow(),
        nonce: o.nonce,
        instance: o.instance ?? c.instance,
        knock: c.knock,
        rebind: o.rebind,
        secret: o.secret,
      }).header;
    super(relay, o.host ?? hostName(c), "/" + (o.protocol ?? "r1") + "/host", { "novadeck-tunnel-admit": header });
    const ping = o.pingMs ?? 1000;
    if (ping > 0) {
      this.opened.then(
        () => {
          this.timer = setInterval(() => this.ws.readyState === WebSocket.OPEN && this.ws.send("ping"), ping);
        },
        () => {},
      );
      this.closed.then(() => this.stopPing());
    }
  }
  stopPing(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** Wait for the next `open <token>`. */
  async nextOpen(timeoutMs = 5000): Promise<string> {
    const m = await this.text(timeoutMs);
    if (!m.startsWith("open ")) throw new Error("expected open, got " + m);
    return m.slice(5);
  }
}

export class Guest extends Sock {
  constructor(relay: Relay, host: string, knock?: Buffer | null, protocol: Protocol = "r1") {
    super(relay, host, "/" + protocol + "/guest");
    if (knock) this.opened.then(() => this.send((protocol === "r2" ? "open " : "knock ") + b64u(knock)), () => {});
  }
}

export function dial(relay: Relay, host: string, token: string | null, protocol: Protocol = "r1"): Sock {
  return new Sock(relay, host, "/" + protocol + "/data", token === null ? {} : { "novadeck-tunnel-pair": token });
}

/** Host online, guest knocks, host dials: returns both ends after their `ready`. */
export async function pair(relay: Relay, host: Host, c: Computer, hostHeader = hostName(c)): Promise<{ guest: Guest; data: Sock; ready: string }> {
  const guest = new Guest(relay, hostHeader, c.knock);
  const token = await host.nextOpen();
  const data = dial(relay, hostHeader, token);
  await data.opened;
  const ready = await data.text();
  const g = await guest.text();
  if (g !== "ready") throw new Error("guest got " + g);
  return { guest, data, ready };
}

export const OPEN_WILDCARD = { MODE: "open", DOMAIN, TEST_TIMESCALE: "10", IP_RATE: "1000000" };
export const SECRET = "correct horse battery staple, 32+";
