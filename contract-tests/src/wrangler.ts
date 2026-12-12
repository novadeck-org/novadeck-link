// SPDX-License-Identifier: AGPL-3.0-or-later
// RELAY_TARGET=cloudflare: run the Cloudflare build under `wrangler dev`, locally, on a scratch
// HOME so wrangler writes nothing to the real one. Every setting is passed, unset ones as empty,
// so the config's own dev vars never leak into a test.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLOUDFLARE = fileURLToPath(new URL("../../cloudflare/", import.meta.url));
const KEYS = ["RELAY_POLICY", "MODE", "ADMIT_SECRET", "DOMAIN", "ORIGIN", "DRAIN", "RATE", "BURST", "CAP", "COMMIT", "TEST_TIMESCALE", "IP_RATE", "MAX_HOSTS", "NO_NEW_SLOTS", "HSTS", "DENY_SLOTS"];

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export async function launchWrangler(env: Record<string, string>, stateDir: string): Promise<{ child: ChildProcess; port: number }> {
  const port = await freePort();
  const home = join(stateDir, "home");
  mkdirSync(home, { recursive: true });
  const vars = KEYS.flatMap((k) => k === "RELAY_POLICY" && env[k] === undefined ? [] : ["--var", `${k}:${env[k] ?? ""}`]);
  const child = spawn(
    join(CLOUDFLARE, "node_modules/.bin/wrangler"),
    // The test client needs only the HTTP port. Let the OS choose the inspector
    // port so two local suites cannot race for the default inspector address.
    ["dev", "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", "0",
      "--persist-to", join(stateDir, "wrangler"), "--show-interactive-dev-session=false", ...vars],
    {
      cwd: CLOUDFLARE,
      detached: true,
      env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), WRANGLER_SEND_METRICS: "false", CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  await new Promise<void>((resolve, reject) => {
    const on = (d: Buffer) => {
      log += d.toString();
      if (log.includes("Ready on")) resolve();
      if (process.env.WRANGLER_LOG) process.stderr.write(d);
    };
    child.stdout!.on("data", on);
    child.stderr!.on("data", on);
    child.on("exit", (code) => reject(new Error(`wrangler exited ${code}\n${log}`)));
  });
  // Kill the whole group (wrangler and its workerd), never by name.
  const kill = child.kill.bind(child);
  child.kill = (signal?: NodeJS.Signals | number) => {
    try {
      process.kill(-child.pid!, signal ?? "SIGTERM");
      return true;
    } catch {
      return kill(signal);
    }
  };
  return { child, port };
}
