// SPDX-License-Identifier: AGPL-3.0-or-later
// The stateless front (PROTOCOL.md §1.2, §1.3, §1.10–§1.12): routes a request to an answer, or
// to a slot. It never holds state, so Cloudflare's front and the Node server share it.

import { ADMIT_HEADER, isRefusal, verifyAdmit, type Admission } from "./admit.ts";
import { SLOT_RE } from "./bytes.ts";
import type { Settings } from "./settings.ts";

export interface LoaderMeta {
  commit: string;
  channelVersions: readonly number[];
}

export type LoaderAnswer = { status: number; headers: Record<string, string>; body: Uint8Array | null } | null;

export interface Loader {
  loader: LoaderMeta;
  serveLoader(method: string, pathname: string): LoaderAnswer;
}

export interface FrontRequest {
  method: string;
  /** The Host header as received (may carry a port). */
  host: string;
  pathname: string;
  upgrade: boolean;
  header(name: string): string | null;
}

export type Answer = { status: number; headers: Record<string, string>; body: Uint8Array | string | null };

export type Route =
  | { kind: "answer"; answer: Answer }
  /** Accept the upgrade, then close it at once with this code (a browser sees nothing of a refusal). */
  | { kind: "accept-close"; code: number; reason: string }
  /** /version in the single layout: the slot object adds the binding. */
  | { kind: "version"; object: string }
  | { kind: "host"; object: string; admission: Admission }
  | { kind: "guest"; object: string }
  | { kind: "data"; object: string; token: string | null };

/** The name of the single layout's one slot object. Not slot-shaped, so it can't collide. */
export const SINGLE = "single";

export function baseHeaders(now: number): Record<string, string> {
  return {
    date: new Date(now).toUTCString(),
    "novadeck-tunnel-time": String(now),
    "cache-control": "no-store",
  };
}

/** The loader's way to clear its origin (§1.3): `POST` with this header set to `1`. */
export const CLEAR_PATH = "/loader/clear";
export const CLEAR_HEADER = "novadeck-clear";
export const CLEAR_SITE_DATA = '"storage", "cache", "executionContexts"';

export function refusal(status: number, reason: string, now: number): Answer {
  return {
    status,
    headers: { ...baseHeaders(now), "content-type": "text/plain; charset=utf-8", "novadeck-tunnel-reason": reason },
    body: reason,
  };
}

function json(body: unknown, now: number): Answer {
  return { status: 200, headers: { ...baseHeaders(now), "content-type": "application/json" }, body: JSON.stringify(body) };
}

export function versionBody(settings: Settings, loader: LoaderMeta, now: number, slot: string | null) {
  return {
    relay: "novadeck-link",
    commit: settings.commit,
    loader: loader.commit,
    protocols: ["r1"],
    channels: loader.channelVersions,
    mode: settings.mode,
    layout: settings.layout,
    rate: settings.rate,
    burst: settings.burst,
    cap: settings.cap,
    drained: settings.drained,
    newSlots: settings.newSlots,
    configured: settings.configured,
    time: now,
    slot: settings.layout === "single" ? slot : null,
  };
}

export function versionAnswer(settings: Settings, loader: LoaderMeta, now: number, slot: string | null): Answer {
  return json(versionBody(settings, loader, now, slot), now);
}

function hostname(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

/** The slot's origin, exactly as signatures and prologues bind it (§1.2). */
export function originOf(settings: Settings, host: string, slot: string | null): string {
  if (settings.layout === "wildcard") return settings.origin ? settings.origin.replace("{slot}", slot ?? "") : `https://${slot}.${settings.domain}`;
  if (settings.origin) return settings.origin;
  return "https://" + host.toLowerCase().replace(/:443$/, "");
}

export async function route(req: FrontRequest, settings: Settings, loader: Loader, now: number): Promise<Route> {
  const answer = (a: Answer): Route => ({ kind: "answer", answer: a });

  let slot: string | null = null;
  if (settings.layout === "wildcard") {
    const name = hostname(req.host);
    const suffix = "." + settings.domain;
    const label = name.endsWith(suffix) ? name.slice(0, -suffix.length) : "";
    if (!SLOT_RE.test(label)) return answer(refusal(404, "not-a-slot", now));
    slot = label;
  }
  const object = slot ?? SINGLE;
  const path = req.pathname;

  if (path === "/version") {
    if (settings.layout === "single" && settings.configured) return { kind: "version", object };
    return answer(versionAnswer(settings, loader.loader, now, null));
  }
  if (path === "/r1/state") {
    return answer(json({ commit: settings.commit, drained: settings.drained, configured: settings.configured, time: now }, now));
  }

  // Wipes the origin (`executionContexts` would end its other tabs too, but no browser acts on it
  // yet; §1.3). Only a same-origin fetch can send
  // the header: a navigation can't, and another site's fetch would need a preflight the relay never
  // grants. So no link or form can make a phone forget its pairings. Configured or not.
  if (path === CLEAR_PATH) {
    if (req.method === "POST" && req.header(CLEAR_HEADER) === "1") {
      return answer({ status: 204, headers: { ...baseHeaders(now), "clear-site-data": CLEAR_SITE_DATA }, body: null });
    }
    return answer(refusal(404, "not-found", now));
  }

  const upgradePath = path === "/r1/host" || path === "/r1/guest" || path === "/r1/data";
  if (upgradePath) {
    if (!req.upgrade) return answer(refusal(426, "upgrade", now));
    if (settings.drained) return { kind: "accept-close", code: 4007, reason: "drained" };
    if (!settings.configured) {
      if (path === "/r1/guest") return { kind: "accept-close", code: 4003, reason: "unconfigured" };
      return answer(refusal(503, "unconfigured", now));
    }
    if (path === "/r1/guest") return { kind: "guest", object };
    if (path === "/r1/data") return { kind: "data", object, token: req.header("novadeck-tunnel-pair") };
    const origin = originOf(settings, req.host, slot);
    const verdict = await verifyAdmit(req.header(ADMIT_HEADER), settings, origin, slot, now);
    if (isRefusal(verdict)) return answer(refusal(verdict.status, verdict.reason, now));
    return { kind: "host", object, admission: verdict };
  }

  if (req.method === "GET" || req.method === "HEAD") {
    const served = loader.serveLoader(req.method, path);
    if (served) return answer({ status: served.status, headers: { date: new Date(now).toUTCString(), ...served.headers }, body: served.body });
  }
  if (!settings.configured) return answer(refusal(503, "unconfigured", now));
  return answer(refusal(404, "not-found", now));
}
