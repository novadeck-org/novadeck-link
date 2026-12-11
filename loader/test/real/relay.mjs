// SPDX-License-Identifier: GPL-3.0-or-later
// Starts the Node relay (node/src/main.ts) for the loader's end-to-end tests, serving this
// package's dist/serve.js, and stops it (its own process only).
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "../..")

/** A port free on every interface the relay listens on (`::`), chosen before it starts: the relay's
 * ORIGIN setting names it. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "::", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

/**
 * `RELAY_DIR` is the repo holding node/ (default: this one). `port` defaults to `RELAY_PORT`, else
 * a free one; the answer says which.
 */
export const startRelay = async ({ port: given, layout = "wildcard", secret,
  policy = JSON.stringify({ format: 1, revision: 1, mode: "any", keys: [], floor: "0.0.0", revoked: [] }),
} = {}) => {
  const port = given ?? (process.env.RELAY_PORT ? Number(process.env.RELAY_PORT) : await freePort())
  const repo = process.env.RELAY_DIR ?? join(root, "..")
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT: String(port),
    HOST: "::",
    ...(policy === null ? {} : { RELAY_POLICY: policy }),
    LOADER_MODULE: join(root, "dist/serve.js"),
    STATE_DIR: mkdtempSync(join(process.env.SCRATCH ?? tmpdir(), "relay-state-")),
    // Every test's page and the test host reach the relay from one address, and a fast run of
    // them passes its limit for one (50 requests under /r1/ in 10 s), which answers 429: a pairing
    // then stops at "The connection dropped" for no fault of the loader's.
    IP_RATE: "1000",
    ...(layout === "wildcard"
      ? { MODE: "open", DOMAIN: "localhost", ORIGIN: `http://{slot}.localhost:${port}` }
      : { MODE: "owner", ORIGIN: `http://localhost:${port}`, ADMIT_SECRET: secret }),
  }
  const child = spawn(process.execPath, ["node/src/main.ts"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the relay didn't start:\n${output}`)), 15_000)
    const read = (chunk) => {
      output += chunk
      if (output.includes("listening on")) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout.on("data", read)
    child.stderr.on("data", read)
    child.on("exit", (code) => reject(new Error(`the relay exited (${code}):\n${output}`)))
  })
  return {
    port,
    output: () => output,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve()
        child.on("exit", resolve)
        child.kill("SIGTERM")
      }),
  }
}
