// SPDX-License-Identifier: AGPL-3.0-or-later
// The loader's files are the same from both builds (design §6): the Node relay and the Worker
// under `wrangler dev`, side by side, answer every loader path with the same status, the same
// headers (less a few each platform adds on its own) and the same body bytes. Both import
// @novadeck-link/loader/serve, so build it first: `pnpm -r build`. This needs wrangler, so it
// runs with RELAY_TARGET=cloudflare (`pnpm test:cloudflare`) or LOADER_COMPARE=1.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { computer, DOMAIN, hostName, TARGET, TEST_POLICY } from "../src/harness.ts";
import { launchWrangler } from "../src/wrangler.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const enabled = TARGET === "cloudflare" || process.env.LOADER_COMPARE === "1";

/**
 * Headers a platform adds by itself, which say nothing about what the loader serves. Framing is
 * the platform's: the Worker under workerd streams a 200 chunked and sizes a 302/404, Node the
 * other way round, so content-length is compared only on HEAD, where it is the answer's one fact
 * about the body (a GET compares the body's length and hash instead). The relay's clock header
 * differs by the milliseconds between the two requests. `vary` is ignored too: serveLoader sets
 * none today; if it ever does, take it off this list so a difference shows.
 */
const ignored = new Set(["date", "connection", "keep-alive", "server", "alt-svc", "report-to", "nel", "vary", "transfer-encoding", "novadeck-tunnel-time"]);

type Answer = { status: number; headers: Record<string, string>; sha256: string; length: number }

const request = (port: number, host: string, method: string, path: string): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (ignored.has(name) || name.startsWith("cf-") || value === undefined) continue;
          if (name === "content-length" && method !== "HEAD") continue;
          headers[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        const body = Buffer.concat(chunks);
        // Each side on its own: a length it states is the length it sent (no truncated body).
        const stated = res.headers["content-length"];
        if (method !== "HEAD" && stated !== undefined && Number(stated) !== body.length)
          return reject(new Error(`${method} ${path} on :${port}: content-length ${stated}, body ${body.length}`));
        resolve({ status: res.statusCode ?? 0, headers: Object.fromEntries(Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))), sha256: createHash("sha256").update(body).digest("hex"), length: body.length });
      });
    });
    req.on("error", reject);
    req.end();
  });

const startNode = async (env: Record<string, string>, stateDir: string): Promise<{ child: ChildProcess; port: number }> => {
  const child = spawn(process.execPath, ["node/src/main.ts"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", PORT: "0", HOST: "127.0.0.1", STATE_DIR: stateDir, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
      const m = /listening on (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    child.on("exit", (code) => reject(new Error(`node relay exited ${code}`)));
  });
  return { child, port };
};

const stop = (child: ChildProcess | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("exit", () => resolve());
    child.kill("SIGTERM");
  });

describe("loader: the Node and Cloudflare builds serve the same bytes", { skip: !enabled && "needs wrangler: RELAY_TARGET=cloudflare or LOADER_COMPARE=1" }, () => {
  const env = { MODE: "open", DOMAIN, COMMIT: "compare", RELAY_POLICY: TEST_POLICY };
  let node: { child: ChildProcess; port: number };
  let worker: { child: ChildProcess; port: number };
  const host = hostName(computer());

  before(async () => {
    [node, worker] = await Promise.all([
      startNode(env, mkdtempSync(join(tmpdir(), "loader-node-"))),
      launchWrangler(env, mkdtempSync(join(tmpdir(), "loader-worker-"))),
    ]);
  });
  after(async () => {
    await Promise.all([stop(node?.child), stop(worker?.child)]);
  });

  it("both serve the same loader build", async () => {
    const [a, b] = await Promise.all([node, worker].map(async (r) => JSON.parse(await versionOf(r.port, host))));
    assert.equal(a.loader, b.loader);
    assert.notEqual(a.loader, "stub");
    assert.deepEqual(a.policy, b.policy);
    assert.equal(a.policy.digest, createHash("sha256").update(TEST_POLICY).digest("hex"));
  });

  const built = Object.keys(JSON.parse(readFileSync(join(ROOT, "loader/dist/headers.json"), "utf8")) as Record<string, unknown>);
  const cases: [string, string][] = [
    ...built.flatMap((path): [string, string][] => [["GET", path], ["HEAD", path]]),
    ["GET", "/index.html"],
    ["GET", "/?from=app"],
    ["GET", "/app"],
    ["GET", "/app/"],
    ["GET", "/app/x/y.js"],
    ["HEAD", "/app/"],
    ["POST", "/"],
    ["PUT", "/client.js"],
    ["GET", "/loader/nope.js"],
    ["GET", "/loader/viewer-frame/0000000000000000000000000000000000000000000000000000000000000000.html"],
  ];

  for (const [method, path] of cases)
    it(`${method} ${path}`, async () => {
      const [a, b] = await Promise.all([request(node.port, host, method, path), request(worker.port, host, method, path)]);
      assert.deepEqual(b, a, `${method} ${path}: Cloudflare (actual) vs Node (expected)`);
    });
});

const versionOf = (port: number, host: string): Promise<string> =>
  new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: "/version", headers: { host } }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve(text));
      })
      .on("error", reject);
  });
