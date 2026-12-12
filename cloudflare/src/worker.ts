// SPDX-License-Identifier: AGPL-3.0-or-later
// The relay on Cloudflare: a stateless Worker front, and one Durable Object per slot (the single
// layout uses one object). Sockets hibernate; state lives in their attachments; deadlines in the
// object's alarm, set only while one is due (design §3). No console calls (design §8, "Logs").

import { DurableObject } from "cloudflare:workers";
import {
  deniedSlotOf,
  loaderStub,
  readSettings,
  refusal,
  route,
  Slot,
  versionAnswer,
  type Admission,
  type Answer,
  type Env as SettingsEnv,
  type FrontRequest,
  type Platform,
  type Protocol,
  type RelaySocket,
  type Settings,
  HSTS_VALUE,
  hstsFor,
} from "@novadeck-link/relay";
import { loaderFor } from "#loader";

interface Env {
  SLOT: DurableObjectNamespace<SlotObject>;
  [key: string]: unknown;
}

/** What the front tells an object about a request. Always set by the front, never from outside. */
const INTERNAL = "x-novadeck-internal";
type Upgrade =
  | { kind: "host"; admission: Admission; protocol?: Protocol }
  | { kind: "guest"; protocol?: Protocol }
  | { kind: "data"; token: string | null; protocol?: Protocol };
type Internal = Upgrade | { kind: "version" } | { kind: "deny" };

let cached: { env: Env; settings: Promise<Settings> } | null = null;
function settingsOf(env: Env): Promise<Settings> {
  if (cached?.env !== env) cached = { env, settings: readSettings(env as unknown as SettingsEnv) };
  return cached.settings;
}

function respond(a: Answer, method = "GET"): Response {
  const body = method === "HEAD" || a.body === null ? null : a.body;
  return new Response(body, { status: a.status, headers: a.headers });
}

/** Accept an upgrade and close it at once: a browser sees nothing of an HTTP refusal (§1.3). */
function acceptClose(code: number, reason: string): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/** With `HSTS=1`, every answer the Worker makes for a slot's name carries `Strict-Transport-Security`
 *  (`hstsFor`; a 101 has no use for it). A browser ignores it over plain http (`wrangler dev`), as
 *  RFC 6797 §8.1 says. Answers the platform makes itself (its rate rule's 429, its error pages)
 *  don't carry it. */
function sealed(res: Response, request: Request, settings: Settings): Response {
  if (res.status === 101 || !hstsFor(settings, new URL(request.url).host)) return res;
  const headers = new Headers(res.headers);
  headers.set("strict-transport-security", HSTS_VALUE);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const settings = await settingsOf(env);
    // A denied slot's object may still hold sockets from before the deny, and nothing else may wake
    // it (the platform answers pings): each request to it under either relay prefix tells it (§1.12, DENY_SLOTS).
    const url = new URL(request.url);
    const denied = deniedSlotOf(settings, url.host);
    if (denied !== null && (url.pathname.startsWith("/r1/") || url.pathname.startsWith("/r2/"))) {
      const headers = new Headers({ [INTERNAL]: JSON.stringify({ kind: "deny" } satisfies Internal) });
      ctx.waitUntil(env.SLOT.get(env.SLOT.idFromName(denied)).fetch(new Request(request.url, { headers })).then(() => {}, () => {}));
    }
    return sealed(await answer(request, env, settings), request, settings);
  },
} satisfies ExportedHandler<Env>;

async function answer(request: Request, env: Env, settings: Settings): Promise<Response> {
  const loader = env.LOADER_STUB === "1" ? loaderStub : await loaderFor(env.RELAY_POLICY);
  const url = new URL(request.url);
  const now = Date.now();
  const front: FrontRequest = {
    method: request.method,
    host: url.host,
    pathname: url.pathname,
    upgrade: (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket",
    header: (name) => request.headers.get(name),
  };
  const r = await route(front, settings, loader, now);
  if (r.kind === "answer") return respond(r.answer, request.method);
  if (r.kind === "accept-close") return acceptClose(r.code, r.reason);
  const stub = env.SLOT.get(env.SLOT.idFromName(r.object));
  const internal: Internal =
    r.kind === "host" ? { kind: "host", admission: r.admission } : r.kind === "data" ? { kind: "data", token: r.token } : { kind: r.kind };
  // Omit the field for r1 so a rolling deployment still speaks to an older object.
  if (r.kind !== "version" && r.protocol === "r2") Object.assign(internal, { protocol: r.protocol });
  const headers = new Headers(request.headers);
  headers.set(INTERNAL, JSON.stringify(internal));
  const forwarded = new Request(request.url, { method: request.method, headers });
  if (r.kind === "version") {
    const res = await stub.fetch(forwarded);
    const { slot } = (await res.json()) as { slot: string | null };
    return respond(versionAnswer(settings, loader.loader, Date.now(), slot));
  }
  return stub.fetch(forwarded);
}

class CloudflarePlatform implements Platform {
  readonly checkBuffered = false;
  private readonly ctx: DurableObjectState;
  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }
  now(): number {
    return Date.now();
  }
  sockets(tag?: string): RelaySocket[] {
    return this.ctx.getWebSockets(tag) as unknown as RelaySocket[];
  }
  autoPing(socket: RelaySocket): number | null {
    return this.ctx.getWebSocketAutoResponseTimestamp(socket as unknown as WebSocket)?.getTime() ?? null;
  }
  getAlarm(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }
  setAlarm(at: number): Promise<void> {
    return this.ctx.storage.setAlarm(at);
  }
  deleteAlarm(): Promise<void> {
    return this.ctx.storage.deleteAlarm();
  }
  get<T>(key: string): Promise<T | undefined> {
    return this.ctx.storage.get<T>(key);
  }
  put(key: string, value: unknown): Promise<void> {
    return this.ctx.storage.put(key, value);
  }
}

export class SlotObject extends DurableObject<Env> {
  private slot!: Slot;
  private settings!: Settings;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by Cloudflare without waking the object (P5): liveness is read back from it.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => {
      this.settings = await settingsOf(env);
      this.slot = new Slot(new CloudflarePlatform(ctx), this.settings);
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const raw = request.headers.get(INTERNAL);
    const now = Date.now();
    if (!raw) return respond(refusal(404, "not-found", now));
    const internal = JSON.parse(raw) as Internal;
    if (internal.kind === "version") return Response.json({ slot: await this.slot.bound() });
    if (internal.kind === "deny") {
      await this.slot.deny();
      return new Response(null, { status: 204 });
    }
    // A binding write, token consumption and socket installation form one turn.
    return this.ctx.blockConcurrencyWhile(async () => {
      if (deniedSlotOf(this.settings, new URL(request.url).host)) await this.slot.deny();
      return this.upgrade(internal);
    });
  }

  private async upgrade(internal: Upgrade): Promise<Response> {
    const d =
      internal.kind === "host"
        ? await this.slot.admitHost(internal.admission, internal.protocol)
        : internal.kind === "guest"
          ? await this.slot.admitGuest(internal.protocol)
          : await this.slot.claim(internal.token, internal.protocol);
    if (d.kind === "refuse") {
      if (d.reason === "drained") return acceptClose(4007, d.reason);
      if (internal.kind === "guest") return acceptClose(4003, d.reason);
      return respond(refusal(d.status, d.reason, Date.now()));
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    try {
      this.ctx.acceptWebSocket(server, d.tags);
      server.serializeAttachment(d.attachment);
    } catch (error) {
      await d.abort?.();
      throw error;
    }
    d.after(server as unknown as RelaySocket);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.slot.message(ws as unknown as RelaySocket, message);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.slot.closed(ws as unknown as RelaySocket, code, reason);
    try {
      ws.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, reason);
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.slot.closed(ws as unknown as RelaySocket, 1006, "");
  }

  override async alarm(): Promise<void> {
    await this.slot.alarm();
  }
}
