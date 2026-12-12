// SPDX-License-Identifier: AGPL-3.0-or-later
// The relay's settings (PROTOCOL.md §1.12): the same names in both builds.

import { sha256Hex, SLOT_RE } from "./bytes.ts";

export const KiB = 1024;
export const MiB = 1024 * KiB;

/** The cap's floor: 2 × (1 MiB window + 256 KiB receipt step). */
export const CAP_FLOOR = 2 * (MiB + 256 * KiB);

export type Mode = "open" | "owner";
export type Layout = "wildcard" | "single";

export interface Timing {
  /** A guest's knock deadline. */
  knockMs: number;
  /** A waiting (or checked) guest's deadline from arrival. */
  waitMs: number;
  /** A reservation's deadline. */
  pairMs: number;
  /** The host's ping interval; live within 1.5 intervals, dead past 2. */
  pingMs: number;
  /** How often a queued guest re-checks a control socket that isn't live. */
  pollMs: number;
}

export interface Settings {
  mode: Mode;
  layout: Layout;
  /** Wildcard layout: the tunnel domain, lowercase. */
  domain: string | null;
  /** Single layout: a fixed origin, else the request's host. Wildcard: a template with {slot}, or null. */
  origin: string | null;
  secret: Uint8Array | null;
  /** SHA-256 of the secret, hex; null in open mode or with none. */
  secretHash: string | null;
  drained: boolean;
  /** Wildcard layout: hosts of slots the relay hasn't admitted before are refused (§1.11). */
  newSlots: boolean;
  /** `Strict-Transport-Security` on every HTTP answer (§1.12; Node only behind a trusted proxy). */
  hsts: boolean;
  rate: number;
  burst: number;
  cap: number;
  commit: string;
  /** Wildcard layout: slots the operator turned away (`DENY_SLOTS`, §1.12). */
  deniedSlots: ReadonlySet<string>;
  configured: boolean;
  /** Why not configured, for tests and logs only (never sent). */
  unconfigured: string | null;
  timing: Timing;
  /** Per-IP upgrades under /r1/ or /r2/ per 10 s (Node). */
  ipRate: number;
  maxHosts: number;
  /** Limits a deployment never changes in r1; kept here so tests can read them. */
  guestPool: number;
  waitingMax: number;
  reservations: number;
  pairs: number;
  openRate: number;
  openBurst: number;
}

export type Env = Record<string, string | undefined>;

const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : NaN;
};

export async function readSettings(env: Env): Promise<Settings> {
  const problems: string[] = [];
  const rawMode = env.MODE ?? "";
  let mode: Mode = "owner";
  if (rawMode === "open") mode = "open";
  else if (rawMode !== "" && rawMode !== "owner") problems.push("mode");

  const domain = env.DOMAIN ? env.DOMAIN.toLowerCase().replace(/\.$/, "") : null;
  const layout: Layout = domain ? "wildcard" : "single";
  if (layout === "single" && mode === "open") problems.push("open-single");

  let secret: Uint8Array | null = null;
  let secretHash: string | null = null;
  if (mode === "owner") {
    const s = env.ADMIT_SECRET;
    if (!s) problems.push("no-secret");
    else {
      secret = new TextEncoder().encode(s);
      if (secret.length < 32) problems.push("short-secret");
      else if (secret.length > 256) problems.push("long-secret");
      secretHash = await sha256Hex(secret);
    }
  }

  const hostLimit = env.MAX_HOSTS || "16";
  const validLimit = /^[1-9][0-9]?$/.test(hostLimit) && Number(hostLimit) <= 65;
  if (!validLimit) problems.push("max-hosts");

  const rate = num(env.RATE, 8 * MiB);
  const burst = num(env.BURST, 4 * MiB);
  const cap = num(env.CAP, 4 * MiB);
  if (Number.isNaN(rate) || Number.isNaN(burst) || Number.isNaN(cap)) problems.push("number");
  if (cap < CAP_FLOOR) problems.push("cap");
  // One maximum-size message must always fit the rate window.
  if (rate < 64 * KiB || burst < 64 * KiB) problems.push("rate");

  // DENY_SLOTS (wildcard only): slots, separated by commas or whitespace, each as a bare slot, its
  // hostname or its URL, as an operator pastes it in a hurry. One that still isn't slot-shaped is a
  // typo that would deny nothing: unconfigured, so it shows. The single layout ignores it.
  const deniedSlots = new Set<string>();
  if (layout === "wildcard") {
    for (const raw of (env.DENY_SLOTS ?? "").toLowerCase().split(/[\s,]+/)) {
      if (raw === "") continue;
      let s = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
      if (s.endsWith("." + domain)) s = s.slice(0, -(domain!.length + 1));
      if (SLOT_RE.test(s)) deniedSlots.add(s);
      else problems.push("deny-slots");
    }
  }

  // Test-only: divides every relay deadline, so the suite can check them in seconds. Never set in a deployment.
  const scale = num(env.TEST_TIMESCALE, 1) || 1;
  const timing: Timing = {
    knockMs: 5_000 / scale,
    waitMs: 600_000 / scale,
    pairMs: 10_000 / scale,
    pingMs: 30_000 / scale,
    pollMs: 10_000 / scale,
  };

  // ORIGIN: in the single layout, the one origin; in the wildcard layout, an optional template with
  // `{slot}`, for local runs such as http://{slot}.localhost:8787 (a browser treats *.localhost as
  // secure). Unset, a wildcard slot's origin is https://<slot>.<DOMAIN>.
  const origin = env.ORIGIN ? env.ORIGIN.toLowerCase().replace(/\/$/, "").replace(/^(https:\/\/[^/]*):443$/, "$1") : null;
  if (origin && !/^https?:\/\/[^/?#]+$/.test(origin)) problems.push("origin");
  if (origin && layout === "wildcard" && origin.split("{slot}").length !== 2) problems.push("origin");
  if (origin && layout === "single" && origin.includes("{slot}")) problems.push("origin");

  return {
    mode,
    layout,
    domain,
    origin,
    secret,
    secretHash,
    drained: env.DRAIN === "1",
    // The switch means nothing in the single layout, where the binding decides (§1.11).
    newSlots: env.NO_NEW_SLOTS !== "1" || layout === "single",
    hsts: env.HSTS === "1",
    rate,
    burst,
    cap,
    commit: env.COMMIT || "dev",
    deniedSlots,
    configured: problems.length === 0,
    unconfigured: problems.length ? problems.join(",") : null,
    timing,
    ipRate: num(env.IP_RATE, 50) || 50,
    maxHosts: validLimit ? Number(hostLimit) : 16,
    guestPool: 24,
    waitingMax: 16,
    reservations: 8,
    pairs: 16,
    openRate: 4,
    openBurst: 8,
  };
}
