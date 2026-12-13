// SPDX-License-Identifier: AGPL-3.0-or-later
// A post-deploy smoke check of a live open-mode wildcard relay, on a fresh throwaway slot:
// /version, /v1/state, the loader's `/`, the host's `admitted` and `ping`, and a guest's `open K`.
// The guest gets `ready host=K` and the data socket gets `ready` with limits. Check 1 MiB each
// way with receipts, close propagation and close latency. Print one JSON report and exit 1
// if any step fails.
//
//   node scripts/smoke.ts                                  # https://{slot}.novadeck.link
//   node scripts/smoke.ts --origin 'https://{slot}.example.net'
//   node scripts/smoke.ts --origin 'http://{slot}.localhost:8789' --connect 127.0.0.1:8789
//
// --commit and --policy name the deployed artifact and the exact policy snapshot. They default to HEAD and origin/main.
// --connect sends every request to that address with the slot's Host header (local runs only).
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import { admitHeader, b64u, knockOf, minuteNow, newSlotKey, slotOf } from "../src/v1.ts";

const arg = (name: string, fallback: string | null = null): string | null => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : fallback;
};
const template = arg("--origin", "https://{slot}.novadeck.link")!;
const connect = arg("--connect");
const expectedCommit = arg("--commit") ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const policyPath = arg("--policy");
const policyBytes = policyPath ? readFileSync(policyPath) : execFileSync("git", ["show", "origin/main:policy/relay.json"]);
const expectedPolicy = JSON.parse(policyBytes.toString("utf8")) as { format: number; revision: number };
const expectedDigest = createHash("sha256").update(policyBytes).digest("hex");
if (!/^[0-9a-f]{40}$/.test(expectedCommit)) throw new Error("--commit must be a full commit SHA");

const key = newSlotKey();
const slot = slotOf(key.publicKey);
const hostKey = randomBytes(32);
const knock = knockOf(hostKey);
const origin = template.replace("{slot}", slot);
const url = new URL(origin);
const target = connect ? `${url.protocol}//${connect}` : origin;
const wsBase = target.replace(/^http/, "ws");
const report: Record<string, unknown> = { origin, steps: {} };
const steps = report.steps as Record<string, unknown>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function get(path: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const t = new URL(path, target);
  const req = (t.protocol === "https:" ? httpsRequest : httpRequest)(t, { headers: { host: url.host } });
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

class Sock {
  readonly ws: WebSocket;
  readonly inbox: (string | Buffer)[] = [];
  received = 0;
  closeAt = 0;
  closeFrame: { code: number; reason: string } | null = null;
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;
  private waiters: (() => void)[] = [];
  /** closeTimeout: end the TCP 2 s after the close handshake, as browsers do (PROTOCOL §1.13). */
  constructor(path: string, headers: Record<string, string> = {}, closeTimeout = 2000) {
    this.ws = new WebSocket(wsBase + path, { headers: { host: url.host, ...headers }, perMessageDeflate: false, closeTimeout } as ConstructorParameters<typeof WebSocket>[2]);
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("unexpected-response", (_q, res) => reject(new Error(`refused ${res.statusCode} ${res.headers["novadeck-tunnel-reason"] ?? ""}`)));
      this.ws.once("error", reject);
    });
    this.closed = new Promise((resolve) => this.ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    this.ws.on("message", (d: Buffer, binary: boolean) => {
      if (binary) this.received += d.length;
      this.inbox.push(binary ? d : d.toString());
      for (const w of this.waiters.splice(0)) w();
    });
    // The close frame's own arrival, before any TCP end (ws's receiver emits 'conclude').
    this.opened.then(() => {
      const r = (this.ws as unknown as { _receiver?: { on(e: string, f: (code: number, r: Buffer) => void): void } })._receiver;
      r?.on("conclude", (code: number, reason: Buffer) => {
        this.closeAt = Date.now();
        this.closeFrame = { code, reason: reason.toString() };
      });
    }, () => {});
  }
  async text(ms = 10_000): Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      const i = this.inbox.findIndex((m) => typeof m === "string");
      if (i >= 0) return this.inbox.splice(i, 1)[0] as string;
      if (Date.now() > end) throw new Error("no text within " + ms + " ms");
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 100);
      });
    }
  }
}

async function step<T>(name: string, f: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const v = await f();
    // Only plain facts go in the report, never the sockets a step hands on.
    const facts = v instanceof Sock || !v || typeof v !== "object" ? {} : Object.fromEntries(Object.entries(v).filter(([, x]) => !(x instanceof Sock)));
    steps[name] = { ok: true, ms: Date.now() - t0, ...facts };
    return v;
  } catch (e) {
    steps[name] = { ok: false, ms: Date.now() - t0, error: String(e) };
    throw e;
  }
}

/** Send `total` bytes in 65,535-byte messages, acking at the far end per 256 KiB as contract 1 says. */
async function move(from: Sock, to: Sock, total: number): Promise<{ bytes: number }> {
  let step = 0;
  const onMsg = (_d: Buffer, binary: boolean) => {
    if (!binary) return;
    const k = Math.floor(to.received / (256 * 1024));
    if (k > step) {
      step = k;
      to.ws.send("ack " + to.received);
    }
  };
  to.ws.on("message", onMsg);
  const start = to.received;
  const chunk = randomBytes(65535);
  for (let sent = 0; sent < total; sent += chunk.length) {
    from.ws.send(chunk);
    while (from.ws.bufferedAmount > 512 * 1024) await sleep(2);
  }
  const want = Math.ceil(total / chunk.length) * chunk.length;
  const end = Date.now() + 20_000;
  while (to.received - start < want && Date.now() < end) await sleep(10);
  to.ws.off("message", onMsg);
  if (to.received - start !== want) throw new Error(`got ${to.received - start} of ${want}`);
  return { bytes: want };
}

let failed = false;
const open: Sock[] = [];
try {
  await step("version", async () => {
    // A new route or an old edge replica can lag the deployment. Recheck at the fixed 180s interval.
    let last = "";
    let nextDelay = 180_000;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(nextDelay);
      try {
        const r = await get("/version");
        const retryAfter = r.headers["retry-after"];
        if (typeof retryAfter === "string") {
          const required = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          nextDelay = Number.isFinite(required) ? Math.max(180_000, required) : 180_000;
        } else nextDelay = 180_000;
        const v = JSON.parse(r.status === 200 ? r.body : "{}");
        if (r.status !== 200 || v.relay !== "novadeck-link" || !v.configured || v.drained || v.layout !== "wildcard")
          throw new Error(`${r.status} ${r.body.slice(0, 300)}`);
        if (!Array.isArray(v.protocols) || v.protocols.length !== 1 || v.protocols[0] !== "v1" ||
            !Number.isInteger(v.maxHosts) || v.maxHosts < 1 || v.maxHosts > 65 || !Array.isArray(v.channels) || !v.channels.length)
          throw new Error("invalid v1 capabilities");
        if (typeof v.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(v.commit) || !expectedCommit.startsWith(v.commit))
          throw new Error(`expected commit ${expectedCommit}, got ${String(v.commit)}`);
        if (v.policy?.format !== expectedPolicy.format || v.policy?.revision !== expectedPolicy.revision || v.policy?.digest !== expectedDigest)
          throw new Error(`expected policy ${expectedPolicy.revision} ${expectedDigest}, got ${JSON.stringify(v.policy)}`);
        return { commit: v.commit, loader: v.loader, policy: v.policy, mode: v.mode, rate: v.rate, cap: v.cap,
          skewMs: Number(r.headers["novadeck-tunnel-time"]) - Date.now() };
      } catch (error) { last = String(error); }
    }
    throw new Error(last);
  });
  await step("state", async () => {
    const r = await get("/v1/state");
    if (r.status !== 200) throw new Error(`${r.status} ${r.body}`);
    return { body: JSON.parse(r.body) };
  });
  await step("loader", async () => {
    const r = await get("/");
    if (r.status !== 200) throw new Error(`${r.status}`);
    return { bytes: r.body.length, contentType: r.headers["content-type"] };
  });
  const admit = (instance = randomBytes(16), closeTimeout = 2000) =>
    new Sock("/v1/host", { "novadeck-tunnel-admit": admitHeader({ key, origin, minute: minuteNow(), knock, instance }).header }, closeTimeout);
  const pairWith = async (host: Sock, dataCloseTimeout = 2000) => {
    const guest = new Sock("/v1/guest");
    open.push(guest);
    await guest.opened;
    guest.ws.send("open " + b64u(knock));
    const openMsg = await host.text();
    if (!openMsg.startsWith("open ")) throw new Error("host got " + openMsg);
    const data = new Sock("/v1/data", { "novadeck-tunnel-pair": openMsg.slice(5) }, dataCloseTimeout);
    open.push(data);
    await data.opened;
    const ready = await data.text();
    if (!/^ready rate=\d+ burst=\d+ cap=\d+/.test(ready)) throw new Error("data got " + ready);
    const g = await guest.text();
    if (g !== "ready host=" + b64u(knock)) throw new Error("guest got " + g);
    return { guest, data, ready };
  };
  /** When `s` got its close frame and when its TCP ended, from t0; with no closeTimeout cap. */
  const lag = async (s: Sock, t0: number) => {
    const c = await Promise.race([s.closed, sleep(45_000).then(() => null)]);
    return { frame: s.closeFrame, frameMs: s.closeAt ? s.closeAt - t0 : null, tcpEndMs: c ? Date.now() - t0 : "over 45 s" };
  };
  const host = await step("host", async () => {
    const h = admit();
    open.push(h);
    await h.opened;
    if ((await h.text()) !== "admitted") throw new Error("host was not admitted");
    h.ws.send("ping");
    if ((await h.text()) !== "pong") throw new Error("no pong");
    return h;
  });
  const { guest, data } = await step("pair", () => pairWith(host));
  await step("host→guest 1 MiB", () => move(data, guest, 1024 * 1024));
  await step("guest→host 1 MiB", () => move(guest, data, 1024 * 1024));
  await step("close crosses", async () => {
    const t0 = Date.now();
    guest.ws.close(1000, "smoke");
    const c = await Promise.race([data.closed, sleep(40_000).then(() => null)]);
    if (!c || c.code !== 1000 || c.reason !== "smoke") throw new Error("data closed " + JSON.stringify(c ?? data.closeFrame));
    return { frameMs: data.closeAt ? data.closeAt - t0 : null, closedMs: Date.now() - t0 };
  });
  // How long the relay's side keeps TCP open after a close (on wrangler dev, until the object
  // sleeps: ~10 s). Facts for the report; only a wrong close frame fails these steps.
  await step("close lag: a crossed close", async () => {
    const p = await pairWith(host, 45_000);
    const t0 = Date.now();
    p.guest.ws.close(1000, "lag");
    const l = await lag(p.data, t0);
    if (l.frame?.code !== 1000 || l.frame.reason !== "lag") throw new Error("data got " + JSON.stringify(l.frame));
    return l;
  });
  await step("close lag: the relay's own close (1000 superseded)", async () => {
    host.ws.close(1000);
    await host.closed;
    const instance = randomBytes(16);
    const older = admit(instance, 45_000);
    open.push(older);
    await older.opened;
    const t0 = Date.now();
    const newer = admit(instance);
    open.push(newer);
    await newer.opened;
    const l = await lag(older, t0);
    if (l.frame?.code !== 1000 || l.frame.reason !== "superseded") throw new Error("older got " + JSON.stringify(l.frame));
    newer.ws.close(1000);
    await newer.closed;
    return l;
  });
} catch {
  failed = true;
} finally {
  for (const s of open) if (s.ws.readyState <= 1) s.ws.terminate();
}
report.ok = !failed;
console.log(JSON.stringify(report, null, 2));
process.exit(failed ? 1 : 0);
