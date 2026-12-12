// SPDX-License-Identifier: AGPL-3.0-or-later
// The stateless front (PROTOCOL.md §1.2, §1.3, §1.10–§1.12): routes a request to an answer, or
// to a slot. It never holds state, so Cloudflare's front and the Node server share it.

import { ADMIT_HEADER, isRefusal, verifyAdmit, type Admission } from "./admit.ts";
import { SLOT_RE } from "./bytes.ts";
import type { Protocol } from "./slot.ts";
import type { Settings } from "./settings.ts";

export interface LoaderMeta {
  commit: string;
  channelVersions: readonly number[];
  policy?: { format: number; revision: number; digest: string; mode: "any" | "release" | readonly string[]; keys: readonly string[] } | null;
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
  | { kind: "host"; protocol: Protocol; object: string; admission: Admission }
  | { kind: "guest"; protocol: Protocol; object: string }
  | { kind: "data"; protocol: Protocol; object: string; token: string | null };

/** The name of the single layout's one slot object. Not slot-shaped, so it can't collide. */
export const SINGLE = "single";

export function baseHeaders(now: number): Record<string, string> {
  return {
    date: new Date(now).toUTCString(),
    "novadeck-tunnel-time": String(now),
    "cache-control": "no-store",
  };
}

/** What `HSTS=1` sends: a year, this host and its subdomains. No `preload`: a submission to the
 *  browsers' list is the domain owner's call, and hard to undo. */
export const HSTS_VALUE = "max-age=31536000; includeSubDomains";

/**
 * Whether an answer for this host carries `Strict-Transport-Security` (`HSTS=1`, §1.12). In the
 * wildcard layout only a slot's own name does: `includeSubDomains` from the bare domain, or another
 * name the relay answers `not-a-slot`, would pin every name under it, the operator's other hosts too.
 */
export function hstsFor(settings: Settings, host: string): boolean {
  if (!settings.hsts) return false;
  if (settings.layout === "single") return true;
  const name = hostname(host);
  const suffix = "." + settings.domain;
  return name.endsWith(suffix) && SLOT_RE.test(name.slice(0, -suffix.length));
}

/** The answer with `Strict-Transport-Security` added. */
export function withHsts(a: Answer): Answer {
  return { ...a, headers: { ...a.headers, "strict-transport-security": HSTS_VALUE } };
}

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
    policy: loader.policy ?? null,
    protocols: ["r1", "r2"],
    maxHosts: settings.maxHosts,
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

/** Wildcard layout: the slot this host names, if it names one. */
export function slotOfHost(settings: Settings, host: string): string | null {
  const name = hostname(host);
  const suffix = "." + settings.domain;
  const label = name.endsWith(suffix) ? name.slice(0, -suffix.length) : "";
  return SLOT_RE.test(label) ? label : null;
}

/** Wildcard layout: the slot this host names, if the operator denied it (`DENY_SLOTS`). A build that
 *  can keep sockets across a settings change (Cloudflare) tells that slot's object (`Slot.deny`). */
export function deniedSlotOf(settings: Settings, host: string): string | null {
  if (settings.layout !== "wildcard" || settings.deniedSlots.size === 0) return null;
  const slot = slotOfHost(settings, host);
  return slot !== null && settings.deniedSlots.has(slot) ? slot : null;
}

export async function route(req: FrontRequest, settings: Settings, loader: Loader, now: number): Promise<Route> {
  const answer = (a: Answer): Route => ({ kind: "answer", answer: a });

  const path = req.pathname;
  const protocol = path.startsWith("/r2/") ? "r2" : "r1";
  const guest = path === `/${protocol}/guest`;
  const data = path === `/${protocol}/data`;
  let slot: string | null = null;
  if (settings.layout === "wildcard") {
    const label = slotOfHost(settings, req.host);
    if (label === null) return answer(refusal(404, "not-a-slot", now));
    // Before anything else on it, the loader's page included: a denied slot serves nothing. A
    // guest's upgrade is accepted and closed, as under drain, so a phone hears why (§1.6).
    if (settings.deniedSlots.has(label)) {
      if (guest && req.upgrade) return { kind: "accept-close", code: 4003, reason: "denied" };
      return answer(refusal(403, "denied", now));
    }
    slot = label;
  }
  const object = slot ?? SINGLE;

  if (path === "/version") {
    if (settings.layout === "single" && settings.configured) return { kind: "version", object };
    return answer(versionAnswer(settings, loader.loader, now, null));
  }
  if (path === "/r1/state") {
    return answer(json({ commit: settings.commit, drained: settings.drained, configured: settings.configured, time: now }, now));
  }

  if (guest || data || path === `/${protocol}/host`) {
    if (!req.upgrade) return answer(refusal(426, "upgrade", now));
    if (settings.drained) return { kind: "accept-close", code: 4007, reason: "drained" };
    if (!settings.configured) {
      if (guest) return { kind: "accept-close", code: 4003, reason: "unconfigured" };
      return answer(refusal(503, "unconfigured", now));
    }
    if (guest) return { kind: "guest", protocol, object };
    if (data) return { kind: "data", protocol, object, token: req.header("novadeck-tunnel-pair") };
    const origin = originOf(settings, req.host, slot);
    const verdict = await verifyAdmit(req.header(ADMIT_HEADER), settings, origin, slot, now, protocol);
    if (isRefusal(verdict)) return answer(refusal(verdict.status, verdict.reason, now));
    return { kind: "host", protocol, object, admission: verdict };
  }

  if (req.method === "GET" || req.method === "HEAD") {
    const served = loader.serveLoader(req.method, path);
    if (served) return answer({ status: served.status, headers: { date: new Date(now).toUTCString(), ...served.headers }, body: served.body });
  }
  if (!settings.configured) return answer(refusal(503, "unconfigured", now));
  return answer(refusal(404, "not-found", now));
}
