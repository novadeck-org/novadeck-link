// SPDX-License-Identifier: AGPL-3.0-or-later
// The relay on Node: an HTTP server, ws for the sockets, and the shared core (@novadeck-link/relay).
// Each slot gets a platform shaped like a Durable Object: tagged sockets with attachments, one
// alarm (a timer), and storage (the single layout's binding, kept in a file across restarts).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import {
  readSettings,
  refusal,
  route,
  Slot,
  versionAnswer,
  withHsts,
  hstsFor,
  type Answer,
  type Decision,
  type Env,
  type FrontRequest,
  type Loader,
  type Platform,
  type RelaySocket,
  type Route,
  type Settings,
} from "@novadeck-link/relay";

class NodeSocket implements RelaySocket {
  attachment: unknown = null;
  readonly ws: WebSocket;
  readonly tags: string[];
  constructor(ws: WebSocket, tags: string[]) {
    this.ws = ws;
    this.tags = tags;
  }
  send(m: string | ArrayBuffer | ArrayBufferView): void {
    this.ws.send(m as Parameters<WebSocket["send"]>[0]);
  }
  close(code?: number, reason?: string): void {
    this.ws.close(code, reason);
  }
  serializeAttachment(v: unknown): void {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
  get bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }
}

class NodePlatform implements Platform {
  readonly checkBuffered = true;
  readonly all = new Set<NodeSocket>();
  private alarmAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  slot!: Slot;
  private readonly file: string | null;
  /** Without a STATE_DIR, what the slot stores lives here, kept by the server so it outlives an
   *  idle slot; an entry exists only once the slot has stored something. */
  private readonly memory: { get(): Record<string, unknown> | undefined; set(v: Record<string, unknown>): void };
  private readonly onIdle: () => void;
  constructor(file: string | null, memory: NodePlatform["memory"], onIdle: () => void) {
    this.file = file;
    this.memory = memory;
    this.onIdle = onIdle;
  }
  now(): number {
    return Date.now();
  }
  sockets(tag?: string): RelaySocket[] {
    return [...this.all].filter((s) => tag === undefined || s.tags.includes(tag));
  }
  autoPing(): number | null {
    return null;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }
  async setAlarm(at: number): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.alarmAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.alarmAt = null;
        this.slot
          .alarm()
          .catch((e: unknown) => failed("a slot's alarm", e))
          .then(() => this.idleCheck());
      },
      Math.max(0, at - Date.now()),
    );
  }
  async deleteAlarm(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.alarmAt = null;
  }
  private store(): Record<string, unknown> {
    if (!this.file) return this.memory.get() ?? {};
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  async get<T>(key: string): Promise<T | undefined> {
    return this.store()[key] as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    if (!this.file) {
      this.memory.set({ ...this.store(), [key]: value });
      return;
    }
    const data = { ...this.store(), [key]: value };
    writeFileSync(this.file + ".tmp", JSON.stringify(data));
    renameSync(this.file + ".tmp", this.file);
  }
  /** Upgrades on this slot still deciding: the object stays while one is, even with no socket.
   *  Today each decision runs to its socket without yielding to I/O, so none overlap; this keeps a
   *  future await in one (a store that reads asynchronously) from splitting a slot in two. */
  inFlight = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Lets an unused object go: at once, or, while it remembers an admission's nonce, once that
   *  can't be replayed any more (§1.4, check 8), so dropping it opens no replay window. */
  idleCheck(): void {
    if (this.all.size !== 0 || this.alarmAt !== null || this.inFlight !== 0) return;
    const until = this.slot.replayMemoryUntil();
    const wait = until === null ? 0 : until - Date.now();
    if (wait <= 0) return this.onIdle();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.idleCheck();
    }, wait);
    this.idleTimer.unref();
  }
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
  }
}

export interface RelayOptions {
  env: Env;
  loader: Loader;
  port?: number;
  host?: string;
  /** Where slots keep what they store: the single layout's binding, a wildcard slot's `known`. */
  stateDir?: string;
}

export interface RunningRelay {
  port: number;
  settings: Settings;
  /** How many slot objects the relay holds now (a wildcard relay lets an idle one go). */
  slots(): number;
  close(): Promise<void>;
}

/** Something failed where nothing else catches it: log it, so one request or slot can't end the
 *  process (Node exits on an unhandled rejection) and take every other slot down with it. */
export function failed(what: string, e: unknown): void {
  process.stderr.write(`relay: ${what} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
}

function writeRaw(socket: Duplex, a: Answer): void {
  const body = a.body === null ? Buffer.alloc(0) : Buffer.from(a.body);
  const lines = [`HTTP/1.1 ${a.status} ${http.STATUS_CODES[a.status] ?? ""}`];
  for (const [k, v] of Object.entries(a.headers)) lines.push(`${k}: ${v}`);
  lines.push(`content-length: ${body.length}`, "connection: close", "", "");
  socket.end(Buffer.concat([Buffer.from(lines.join("\r\n")), body]));
}

export async function startRelay(o: RelayOptions): Promise<RunningRelay> {
  const settings = await readSettings(o.env);
  const trustProxy = o.env.TRUST_PROXY === "1";
  const hostOf = (req: http.IncomingMessage): string => {
    const fwdHost = trustProxy ? (req.headers["x-forwarded-host"] as string | undefined)?.split(",").pop()?.trim() : undefined;
    return fwdHost || req.headers.host || "";
  };
  if (settings.hsts && !trustProxy) process.stderr.write("relay: HSTS=1 sends nothing without TRUST_PROXY=1 (Node serves no TLS itself)\n");
  // HSTS=1 means something only to a browser on https, which Node never serves itself: it sends
  // the header only behind a trusted proxy, which ends TLS (a plain-http localhost isn't locked out).
  const sealed = (req: http.IncomingMessage, a: Answer): Answer => (trustProxy && hstsFor(settings, hostOf(req)) ? withHsts(a) : a);
  const stateDir = o.stateDir ?? o.env.STATE_DIR ?? null;
  // Which slots are known lives in STATE_DIR: without it a restart (the only way to turn the switch
  // on) forgets them all, and every host would be refused.
  if (!settings.newSlots && !stateDir) throw new Error("NO_NEW_SLOTS=1 needs STATE_DIR on Node: without it a restart forgets which slots are known");
  if (stateDir) mkdirSync(stateDir, { recursive: true });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  const slots = new Map<string, NodePlatform>();
  const memories = new Map<string, Record<string, unknown>>();

  const platformFor = (object: string): NodePlatform => {
    let p = slots.get(object);
    if (!p) {
      const file = stateDir ? join(stateDir, `${object}.json`) : null;
      const memory = { get: () => memories.get(object), set: (v: Record<string, unknown>) => void memories.set(object, v) };
      const created: NodePlatform = new NodePlatform(file, memory, () => {
        // Forget an idle wildcard slot; what it stored stays (on disk, or in `memories`).
        if (settings.layout === "wildcard" && slots.get(object) === created) slots.delete(object);
      });
      created.slot = new Slot(created, settings);
      slots.set(object, created);
      p = created;
    }
    return p;
  };

  // Per IP, every request under /r1/ (as Cloudflare's rule counts them), over a sliding 10 s.
  const hits = new Map<string, number[]>();
  const overRate = (ip: string, now: number): boolean => {
    const list = (hits.get(ip) ?? []).filter((t) => t > now - 10_000);
    list.push(now);
    hits.set(ip, list);
    return list.length > settings.ipRate;
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, list] of hits) if (!list.some((t) => t > now - 10_000)) hits.delete(ip);
  }, 30_000);
  sweep.unref();

  /** The request as the shared core reads it, or null when the URL parser refuses its target (`400
   *  malformed`): Node's HTTP parser lets through targets such as `http://[` that it throws on. */
  const front = (req: http.IncomingMessage, upgrade: boolean): FrontRequest | null => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      return null;
    }
    return {
      method: req.method ?? "GET",
      host: hostOf(req),
      pathname: url.pathname,
      upgrade,
      header: (name) => {
        const v = req.headers[name.toLowerCase()];
        return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
      },
    };
  };
  const ipOf = (req: http.IncomingMessage): string => {
    if (trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const last = (Array.isArray(xff) ? xff.join(",") : (xff ?? "")).split(",").pop()?.trim();
      if (last) return last;
    }
    return req.socket.remoteAddress ?? "";
  };
  const rateRefused = (req: http.IncomingMessage, f: FrontRequest, now: number): Answer | null => {
    if (!f.pathname.startsWith("/r1/")) return null;
    if (settings.drained && f.upgrade) return null; // drain answers first
    return overRate(ipOf(req), now) ? refusal(429, "rate", now) : null;
  };

  const answer = async (req: http.IncomingMessage): Promise<Answer> => {
    const now = Date.now();
    const f = front(req, false);
    if (!f) return refusal(400, "malformed", now);
    const limited = rateRefused(req, f, now);
    if (limited) return limited;
    const r = await route(f, settings, o.loader, now);
    if (r.kind === "answer") return r.answer;
    if (r.kind === "version") return versionAnswer(settings, o.loader.loader, now, await platformFor(r.object).slot.bound());
    return refusal(426, "upgrade", now);
  };

  // Each listener contains its own failures: a request that fails ends only its own connection.
  const server = http.createServer((req, res) => {
    answer(req)
      .then((a) => {
        const out = sealed(req, a);
        res.writeHead(out.status, out.headers);
        res.end(req.method === "HEAD" || out.body === null ? undefined : out.body);
      })
      .catch((e: unknown) => {
        failed("a request", e);
        if (res.headersSent) return void res.destroy();
        const a = sealed(req, refusal(500, "internal", Date.now()));
        res.writeHead(a.status, a.headers);
        res.end(a.body);
      });
  });

  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    let handed = false;
    upgrade(req, socket, head, () => (handed = true)).catch((e: unknown) => {
      failed("an upgrade", e);
      if (!handed && socket.writable) writeRaw(socket, sealed(req, refusal(500, "internal", Date.now())));
      else socket.destroy();
    });
  });

  /** `handing` is called once the socket is ws's, so a later failure doesn't write HTTP on it. */
  const upgrade = async (req: http.IncomingMessage, socket: Duplex, head: Buffer, handing: () => void): Promise<void> => {
    const now = Date.now();
    const f = front(req, true);
    if (!f) return writeRaw(socket, sealed(req, refusal(400, "malformed", now)));
    const limited = rateRefused(req, f, now);
    if (limited) return writeRaw(socket, sealed(req, limited));
    const r = await route(f, settings, o.loader, now);
    if (r.kind === "answer") return writeRaw(socket, sealed(req, r.answer));
    if (r.kind === "version") return writeRaw(socket, sealed(req, refusal(400, "not-an-upgrade", now)));
    if (r.kind === "accept-close") {
      handing();
      return wss.handleUpgrade(req, socket, head, (ws) => ws.close(r.code, r.reason));
    }
    // The object is made for this request; it goes again once nothing uses it, refused or not, so
    // refusals on fresh slot names can't pile up objects (a claim on a slot with no host, a host
    // under NO_NEW_SLOTS).
    const p = platformFor(r.object);
    p.inFlight++;
    try {
      await upgradeOn(p, r, req, socket, head, handing);
    } finally {
      p.inFlight--;
      p.idleCheck();
    }
  };

  const upgradeOn = async (
    p: NodePlatform,
    r: Extract<Route, { kind: "host" | "guest" | "data" }>,
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    handing: () => void,
  ): Promise<void> => {
    let d: Decision;
    if (r.kind === "host") d = await p.slot.admitHost(r.admission);
    else if (r.kind === "guest") d = await p.slot.admitGuest();
    else d = await p.slot.claim(r.token);
    if (d.kind === "refuse") return writeRaw(socket, sealed(req, refusal(d.status, d.reason, Date.now())));
    const decision = d;
    let accepted: NodeSocket | null = null;
    handing();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const s = new NodeSocket(ws, decision.tags);
      s.serializeAttachment(decision.attachment);
      p.all.add(s);
      accepted = s;
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        p.slot.message(s, isBinary ? data : data.toString("utf8")).catch((e: unknown) => {
          failed("a message", e);
          ws.terminate();
        });
      });
      ws.on("error", () => {
        // the close event follows with 1006
      });
      ws.on("close", (code: number, reason: Buffer) => {
        p.slot
          .closed(s, code, reason.toString("utf8"))
          .catch((e: unknown) => failed("a close", e))
          .then(() => {
            p.all.delete(s);
            p.idleCheck();
          });
      });
      decision.after(s);
    });
    if (!accepted) {
      // The client went before the upgrade finished: end what the decision started.
      const ghost = new NodeSocket(null as unknown as WebSocket, decision.tags);
      ghost.serializeAttachment(decision.attachment);
      ghost.close = () => {};
      ghost.send = () => {};
      p.all.add(ghost);
      try {
        await p.slot.closed(ghost, 1006, "");
      } finally {
        p.all.delete(ghost);
      }
    }
  };

  await new Promise<void>((resolve) => server.listen(o.port ?? 8787, o.host ?? "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (o.port ?? 8787);
  return {
    port,
    settings,
    slots: () => slots.size,
    close: async () => {
      clearInterval(sweep);
      for (const p of slots.values()) {
        p.stop();
        for (const s of p.all) s.ws?.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
