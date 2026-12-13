// SPDX-License-Identifier: GPL-3.0-or-later
// A stub relay and host for the loader's browser tests: it serves `dist/serve.js` as the relay
// does, a `/version` the test controls, and the stub client's `/__stub/*` calls answered as a
// host would, with an app build the test controls. It serves the stub build (`build.mjs --stub`).
import { createHash, randomBytes } from "node:crypto"
import http from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "../..")

export const hostKeyA = Buffer.alloc(32, 7).toString("base64url")
export const hostKeyB = Buffer.alloc(32, 9).toString("base64url")
export const slotA = "abcdefghijklmnopqrstuvwxyz"
export const slotB = "zyxwvutsrqponmlkjihgfedcba"

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** An app build as the host would describe it, with `label` in its asset. */
export const appBuild = (label, { policy = true } = {}) => {
  const csp = "default-src 'none'; script-src 'self'; connect-src 'self'; frame-src 'self'; style-src 'self'"
  const index = Buffer.from(
    `<!doctype html><html><head><meta charset="utf-8">${policy ? `<meta http-equiv="Content-Security-Policy" content="${csp}">` : ""}<title>App</title><script type="module" src="./app.js"></script></head><body><p id="app">starting</p></body></html>`,
  )
  const app = Buffer.from(`
const out = document.getElementById("app")
const client = await import("/client.js")
const asset = await (await fetch("./asset.txt")).text()
const answer = await fetch("./index.html")
window.__app = { asset, api: client.apiVersion, controlled: !!navigator.serviceWorker.controller, headers: Object.fromEntries(answer.headers) }
out.textContent = "App running " + asset
out.dataset.build = asset
`)
  const files = {
    "index.html": {
      bytes: index,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `${csp}; frame-ancestors 'none'`,
        "Cross-Origin-Opener-Policy": "same-origin",
        "X-Frame-Options": "SAMEORIGIN",
        "Set-Cookie": "dropped=1",
      },
    },
    "app.js": { bytes: app, headers: { "Content-Type": "text/javascript; charset=utf-8" } },
    "asset.txt": { bytes: Buffer.from(label), headers: { "Content-Type": "text/plain; charset=utf-8" } },
  }
  return {
    files,
    manifest: {
      build: label,
      files: Object.entries(files).map(([path, f]) => ({ path, size: f.bytes.length, sha256: sha(f.bytes), headers: f.headers })),
    },
  }
}

export const startStub = async () => {
  const { configureLoader } = await import(pathToFileURL(join(root, "dist-stub/serve.js")).href)
  const { serveLoader, loader } = await configureLoader(JSON.stringify({ format: 1, revision: 1, mode: "any", keys: [], floor: "0.0.0", revoked: [] }))
  const state = {
    layout: "wildcard",
    slot: null,
    configured: true,
    drained: false,
    versionDown: false,
    hostHere: true,
    hostKey: hostKeyA,
    unreadable: false,
    // A close the host side ends every connection with, as the client reports it (an Ending).
    close: undefined,
    // Relay and channel versions listed by /version (default: v1 and the loader's own).
    protocols: undefined,
    channels: undefined,
    // Build files can't be fetched: the connection drops mid-download.
    filesDown: false,
    // The next sign-in is registered, and its answer never reaches the phone.
    loseAnswer: false,
    // How many `hello`s get no answer: the connection ends first.
    dropHellos: 0,
    // What /version says of the relay's policy, over the stub loader's own (`{ mode: "any" |
    // "release" | [key ids] }`): the page picks whose words a refusal shows by it. The worker
    // keeps the loader's own policy, which opens the tests' unsigned builds.
    policy: undefined,
    // Words the computer refuses every sign-in with, as a host's `refused` answer carries them.
    refuseWords: undefined,
    codes: new Set(["GOODCODE00000000"]),
    devices: new Set(),
    // The name each sign-in gave for its phone.
    names: [],
    build: appBuild("build-1"),
    requests: [],
  }
  const code = () => {
    const made = randomBytes(8).toString("hex").toUpperCase()
    state.codes.add(made)
    return made
  }
  const json = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(value))
  }
  const bodyOf = (req) =>
    new Promise((resolve) => {
      let text = ""
      req.on("data", (d) => (text += d))
      req.on("end", () => resolve(text ? JSON.parse(text) : {}))
    })
  // What reached the stub, for a failed test to show: each connection and request, the address it
  // came in on, when, and whether it was answered. A page load that hangs with none of these never
  // reached the stub.
  const seen = []
  const note = (what, socket, path) => {
    seen.push({ at: Date.now(), what, local: `${socket.localAddress}:${socket.localPort}`, ...(path && { path }) })
    if (seen.length > 500) seen.splice(0, seen.length - 500)
  }
  const answer = async (req, res) => {
    const url = new URL(req.url, "http://x")
    note("request", req.socket, `${req.method} ${url.pathname}`)
    // And how it ended: answered (sent in full), or dropped before that. A page load that hangs
    // after an answer stalled in the browser; one with neither, here.
    // (Its address kept now: a dropped socket no longer has one.)
    const from = { localAddress: req.socket.localAddress, localPort: req.socket.localPort }
    res.once("finish", () => note("answered", from, `${res.statusCode} ${url.pathname}`))
    res.once("close", () => {
      if (!res.writableFinished) note("dropped", from, url.pathname)
    })
    state.requests.push(url.pathname)
    if (url.pathname === "/version") {
      if (state.versionDown) {
        req.socket.destroy()
        return
      }
      return json(res, 200, {
        relay: "novadeck-link",
        commit: "stub",
        protocols: state.protocols ?? ["v1"],
        maxHosts: 16,
        channels: state.channels ?? loader.channelVersions,
        mode: "open",
        layout: state.layout,
        configured: state.configured,
        drained: state.drained,
        time: Date.now(),
        slot: state.layout === "single" ? state.slot : null,
        loader: loader.commit,
        // The loader's own policy, with what a test sets laid over it (its `mode`).
        policy: state.policy ? { ...loader.policy, ...state.policy } : loader.policy,
      })
    }
    if (url.pathname.startsWith("/__stub/")) {
      const what = url.pathname.slice("/__stub/".length)
      if (what === "host") return json(res, 200, { here: state.hostHere, ...(state.close ? { close: state.close } : {}) })
      if (what === "handshake") {
        if (state.unreadable) return json(res, 200, { ok: false, unreadable: true })
        return json(res, 200, { ok: (await bodyOf(req)).hostKey === state.hostKey })
      }
      if (what === "sign-in") {
        const { code: given, name } = await bodyOf(req)
        state.names.push(name)
        if (state.refuseWords) return json(res, 200, { ok: false, reason: "refused", words: state.refuseWords })
        if (!state.codes.delete(given)) return json(res, 200, { ok: false, reason: "code" })
        const id = randomBytes(16).toString("base64url")
        state.devices.add(id)
        if (state.loseAnswer) {
          state.loseAnswer = false
          return json(res, 200, { ok: false, lost: true, id })
        }
        return json(res, 200, { ok: true, id })
      }
      if (what === "hello") {
        if (state.dropHellos > 0) {
          state.dropHellos -= 1
          return json(res, 200, { ok: false, lost: true })
        }
        return json(res, 200, { ok: state.devices.has((await bodyOf(req)).id) })
      }
      if (what === "manifest") return json(res, 200, state.build.manifest)
      if (what === "file") {
        if (state.filesDown) {
          req.socket.destroy()
          return
        }
        const file = state.build.files[url.searchParams.get("path")]
        if (!file) return json(res, 404, {})
        res.writeHead(200, { "content-type": "application/octet-stream" })
        return res.end(file.bytes)
      }
    }
    const served = serveLoader(req.method, url.pathname)
    if (!served) {
      res.writeHead(404, { "content-type": "text/plain" })
      return res.end("relay 404")
    }
    res.writeHead(served.status, served.headers)
    res.end(served.body ? Buffer.from(served.body) : undefined)
  }
  // Pages ask for `<slot>.localhost`, which resolves to ::1 before 127.0.0.1. A stub on 127.0.0.1
  // alone may get a port another process holds on ::1, and WebKit, connecting there first, then
  // waits on it for good (a page load that times out). So the stub answers on both loopback
  // addresses, at one port free on both.
  const { servers, port } = await onLoopback(answer)
  for (const each of servers) each.on("connection", (socket) => note("connection", socket))
  return {
    state,
    port,
    loader,
    code,
    /** The page's address: `<slot>.localhost` per slot, `localhost` in single-origin mode. */
    origin: (slot) => (slot ? `http://${slot}.localhost:${port}` : `http://localhost:${port}`),
    /** What reached the stub since `since` (ms since the epoch). */
    seenSince: (since) => seen.filter((each) => each.at >= since),
    close: () => Promise.all(servers.map((each) => new Promise((resolve) => each.close(resolve)))),
  }
}

// `server` listening at `port` on `host`, or the error it met.
const listen = (server, port, host) =>
  new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      resolve()
    })
  })

/** Servers of `answer` on 127.0.0.1 and ::1 (where the machine has it), at one free port. */
const onLoopback = async (answer) => {
  for (let tries = 0; tries < 20; tries += 1) {
    const v4 = http.createServer(answer)
    await listen(v4, 0, "127.0.0.1")
    const { port } = v4.address()
    const v6 = http.createServer(answer)
    const met = await listen(v6, port, "::1").then(
      () => undefined,
      (error) => error,
    )
    if (met === undefined) return { servers: [v4, v6], port }
    // A machine without IPv6 loopback has no ::1 to answer on, nor to be sent to.
    if (met.code === "EADDRNOTAVAIL" || met.code === "EAFNOSUPPORT") return { servers: [v4], port }
    await new Promise((resolve) => v4.close(resolve))
    // Another process holds this port on ::1, which is the case to keep away from: another port.
    if (met.code !== "EADDRINUSE") throw met
  }
  throw new Error("No port was free on both 127.0.0.1 and ::1.")
}

// Run by hand: `node test/stub/server.mjs` serves until stopped, on the port it prints.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stub = await startStub()
  console.log(`stub relay on ${stub.origin(slotA)}/#t1.${hostKeyA}.GOODCODE00000000`)
}
