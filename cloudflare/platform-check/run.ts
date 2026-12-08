// SPDX-License-Identifier: AGPL-3.0-or-later
// The platform check: named checks of the Cloudflare relay on a disposable deployment (README.md).
// Prints one JSON report on stdout (progress on stderr); exits 1 if any check fails.
//
//   node cloudflare/platform-check/run.ts list
//   node cloudflare/platform-check/run.ts half-open --origin 'https://{slot}.<domain>'
//   node cloudflare/platform-check/run.ts drain --origin 'https://{slot}.<domain>' --env-file <file>
//   node cloudflare/platform-check/run.ts half-open,slow-receiver --origin 'http://{slot}.localhost:PORT' --connect 127.0.0.1:PORT --local
//
// --origin        the slot origin template, one {slot} (required)
// --connect       send every request to host:port with the slot's Host header (local runs only)
// --env-file      a disposable deployment's env file: the checks that deploy run scripts/deploy.sh on it
// --deployer      instead, a command that takes an action: `up`, `rollback`, `secret` (value on stdin), `down`
// --local         a run under `wrangler dev`: where a deploy would reset every socket, expectations
//                 about the platform become notes. Never on a real deployment.
// Other --name value flags are the checks' own (README.md lists them).
import { fileURLToPath } from "node:url";
import { checks, byName, type Check } from "./checks/index.ts";
import { Deployer, Fail, log, type Ctx, type Flags } from "./lib.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

function parse(argv: string[]): { names: string[]; flags: Map<string, string> } {
  const flags = new Map<string, string>();
  const names: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags.set(a.slice(2), "");
      else {
        flags.set(a.slice(2), next);
        i++;
      }
    } else names.push(a);
  }
  return { names, flags };
}

const { names, flags: map } = parse(process.argv.slice(2));
const flags: Flags = {
  get: (n) => map.get(n),
  has: (n) => map.has(n),
  num: (n, d) => {
    const v = map.get(n);
    if (v === undefined || v === "") return d;
    const x = Number(v);
    if (!Number.isFinite(x)) throw new Error(`--${n} wants a number, got ${v}`);
    return x;
  },
};

if (names[0] === "list" || names.length === 0) {
  for (const c of checks) console.log(`${c.name.padEnd(22)}${c.deploys ? "deploys  " : "no deploy"}  ${c.about}`);
  process.exit(names.length === 0 ? 2 : 0);
}

const template = flags.get("origin");
if (!template || !template.includes("{slot}")) {
  console.error("--origin 'https://{slot}.<domain>' is required");
  process.exit(2);
}
/** A host as the guards compare it: trimmed, lowercased, no trailing dots. */
const normHost = (h: string): string => h.trim().toLowerCase().replace(/\.+$/, "");
const isProd = (h: string): boolean => /(^|\.)novadeck\.link$/.test(normHost(h));
const isLoopback = (h: string): boolean => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(normHost(h)) || normHost(h).endsWith(".localhost");
let originHost: string;
try {
  originHost = new URL(template.replace("{slot}", "x")).hostname;
} catch {
  console.error("--origin is not a URL");
  process.exit(2);
}
const connectArg = flags.get("connect");
const connectHost = connectArg ? connectArg.trim().replace(/:\d+$/, "") : null;
if (isProd(originHost) || (connectHost !== null && isProd(connectHost))) {
  console.error("refusing: this check runs only on a disposable deployment, never on novadeck.link");
  process.exit(2);
}
if (flags.has("local") && (!isLoopback(originHost) || (connectHost !== null && !isLoopback(connectHost)))) {
  console.error("refusing --local: the origin and --connect must be localhost or 127.0.0.1 (a run under wrangler dev)");
  process.exit(2);
}

const selected: Check[] = [];
for (const n of names.flatMap((x) => x.split(","))) {
  if (n === "all") selected.push(...checks);
  else {
    const c = byName(n);
    if (!c) {
      console.error(`no check named ${n}; try: list`);
      process.exit(2);
    }
    selected.push(c);
  }
}

let deployer: Deployer | null = null;
if (flags.get("env-file")) deployer = new Deployer(["bash", HERE + "scripts/deploy.sh", flags.get("env-file")!]);
else if (flags.get("deployer")) deployer = new Deployer(flags.get("deployer")!.split(/\s+/).filter(Boolean));

const report: Record<string, unknown> = { origin: template, local: flags.has("local"), startedAt: new Date().toISOString(), checks: {} };
let failed = false;
for (const check of selected) {
  const steps: Record<string, unknown> = {};
  const notes: Record<string, unknown> = {};
  const ctx: Ctx = {
    target: { template, connect: flags.get("connect") ?? null },
    flags,
    deployer,
    local: flags.has("local"),
    async step(name, f) {
      const t0 = Date.now();
      log(`[${check.name}] ${name}`);
      try {
        const v = await f();
        const facts = !v || typeof v !== "object" ? {} : Object.fromEntries(Object.entries(v as object).filter(([, x]) => typeof x !== "object" || x === null || Array.isArray(x) || Object.getPrototypeOf(x) === Object.prototype));
        steps[name] = { ok: true, ms: Date.now() - t0, ...facts };
        return v;
      } catch (e) {
        steps[name] = { ok: false, ms: Date.now() - t0, error: e instanceof Fail ? e.message : String(e) };
        throw e;
      }
    },
    note(name, value) {
      notes[name] = value;
    },
  };
  let ok = true;
  if (check.deploys && !deployer) {
    ok = false;
    steps["setup"] = { ok: false, error: "needs --env-file <disposable deployment's env file> or --deployer '<command>'" };
  } else {
    try {
      await check.run(ctx);
    } catch (e) {
      ok = false;
      log(`[${check.name}] FAILED: ${e instanceof Fail ? e.message : String(e)}`);
    }
  }
  (report.checks as Record<string, unknown>)[check.name] = { ok, steps, notes };
  if (!ok) failed = true;
}
const pending = Object.values(report.checks as Record<string, { notes: Record<string, unknown> }>).flatMap((c) => (c.notes.billPending ? [String(c.notes.billCommand)] : []));
if (pending.length) {
  report.billPending = true;
  report.billCommands = pending;
}
report.ok = !failed;
console.log(JSON.stringify(report, null, 2));
process.exit(failed ? 1 : 0);
