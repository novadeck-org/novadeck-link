// SPDX-License-Identifier: AGPL-3.0-or-later
// A stand-in deployer for dry runs: `wrangler dev` on a scratch HOME, restarted for each `up`,
// `rollback` and `secret`. A restart resets every socket, as a forced deploy does, so this exercises
// the checks' mechanics and the front's settings, not deferral or hibernation across a deploy.
//
//   node scripts/local-deployer.ts --state <dir> --port <free port> up [--commit X] [--mode open|owner] [--drain 0|1] [--forced]
//   node scripts/local-deployer.ts --state <dir> --port <port> rollback | secret (value on stdin) | down
//
// The wrangler process group is recorded in <dir>/state.json and killed by that group id, only.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLOUDFLARE = fileURLToPath(new URL("../../", import.meta.url));
const argv = process.argv.slice(2);
const take = (name: string): string | null => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1] ?? "";
  argv.splice(i, 2);
  return v;
};
const state = take("--state");
const port = take("--port");
if (!state || !port) throw new Error("--state <dir> and --port <port> are required");
const commit = take("--commit");
const mode = take("--mode");
const drain = take("--drain");
const forced = argv.includes("--forced");
if (forced) argv.splice(argv.indexOf("--forced"), 1);
const action = argv[0];
mkdirSync(state, { recursive: true });
const file = join(state, "state.json");

interface State {
  pgid: number | null;
  vars: Record<string, string>;
  history: Record<string, string>[];
}
const saved: State = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { pgid: null, vars: {}, history: [] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stop(): void {
  if (saved.pgid) {
    try {
      process.kill(-saved.pgid, "SIGTERM");
    } catch {}
    saved.pgid = null;
  }
}

async function start(vars: Record<string, string>): Promise<void> {
  stop();
  await sleep(500);
  const home = join(state!, "home");
  mkdirSync(home, { recursive: true });
  const keys = ["MODE", "ADMIT_SECRET", "DOMAIN", "ORIGIN", "DRAIN", "RATE", "BURST", "CAP", "COMMIT", "TEST_TIMESCALE", "IP_RATE"];
  const args = ["dev", "--port", port!, "--ip", "127.0.0.1", "--persist-to", join(state!, "wrangler"), "--show-interactive-dev-session=false", ...keys.flatMap((k) => ["--var", `${k}:${vars[k] ?? ""}`])];
  const logPath = join(state!, "wrangler.log");
  writeFileSync(logPath, "");
  const out = openSync(logPath, "a");
  const child = spawn(join(CLOUDFLARE, "node_modules/.bin/wrangler"), args, {
    cwd: CLOUDFLARE,
    detached: true,
    stdio: ["ignore", out, out],
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), WRANGLER_SEND_METRICS: "false", CI: "true" },
  });
  child.unref();
  closeSync(out);
  saved.pgid = child.pid ?? null;
  for (let i = 0; i < 240; i++) {
    if (readFileSync(logPath, "utf8").includes("Ready on")) return;
    await sleep(250);
  }
  throw new Error("wrangler dev did not become ready; see " + logPath);
}

const base = (): Record<string, string> => ({ DOMAIN: "localhost", ORIGIN: `http://{slot}.localhost:${port}`, ...saved.vars });
try {
  if (action === "up") {
    const vars = { ...base(), COMMIT: commit ?? "dev", MODE: mode ?? "open", DRAIN: drain ?? "0" };
    saved.history.push(saved.vars);
    saved.vars = vars;
    await start(vars);
    console.log(`local: up commit=${vars.COMMIT} mode=${vars.MODE} drain=${vars.DRAIN}`);
  } else if (action === "rollback") {
    const prev = saved.history.pop();
    if (!prev) throw new Error("nothing to roll back to");
    saved.vars = prev;
    await start(base());
    console.log("local: rolled back to commit " + prev.COMMIT);
  } else if (action === "secret") {
    const value = readFileSync(0, "utf8");
    saved.vars = { ...saved.vars, ADMIT_SECRET: value };
    await start(base());
    console.log(`local: secret set (${value.length} bytes)`);
  } else if (action === "down") {
    stop();
    console.log("local: down");
  } else throw new Error("unknown action " + action);
} finally {
  writeFileSync(file, JSON.stringify(saved));
}
