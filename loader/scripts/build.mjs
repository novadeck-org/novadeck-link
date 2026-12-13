// SPDX-License-Identifier: GPL-3.0-or-later
// Builds the loader: the page's scripts, the service worker, `/client.js` from the channel
// library's guest role, and the viewer frames, into `dist/www/` (to look at) and `dist/serve.js`
// (what the relays import): every file inlined with the headers it's served with.
//
//   node scripts/build.mjs            the real client (@novadeck/link-client/guest)
//   node scripts/build.mjs --stub     the test stub in place of the client, into dist-stub/
//   node scripts/build.mjs --client <entry>
//   node scripts/build.mjs --bench    also /loader/bench.html (client/bench/dist/bench.html), for P3
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as esbuild from "esbuild"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const stub = args.includes("--stub")
const bench = args.includes("--bench") || process.env.LOADER_BENCH === "1"
// A stub build never lands where the relays import from.
const dist = join(root, stub ? "dist-stub" : "dist")
const www = join(dist, "www")
const clientFlag = args.indexOf("--client")

const sha256 = (bytes, encoding = "hex") => createHash("sha256").update(bytes).digest(encoding)

const clientEntry = () => {
  if (stub) return join(root, "test/stub/client.ts")
  if (clientFlag >= 0) return args[clientFlag + 1]
  try {
    return fileURLToPath(import.meta.resolve("@novadeck/link-client/guest"))
  } catch {
    console.error("The channel library (@novadeck/link-client/guest) isn't installed: build it, or use --stub.")
    process.exit(1)
  }
}

// The page's policy: its own scripts and styles only, its own relay to talk to.
const loaderPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ")

const common = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
}
const fresh = { "cache-control": "no-cache" }
const types = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  webmanifest: "application/manifest+json",
  woff2: "font/woff2",
}

// The page's three fonts, subsets of the app's own (static/fonts/README.md), named by their contents
// so a phone keeps them for good: the page and its stylesheet name them by the `@NAME@` they stand
// for.
const fontsOf = async () => {
  const fonts = new Map()
  for (const [token, name] of [["@INTER@", "Inter-loader"], ["@ARCHIVO@", "Archivo-wordmark"], ["@MONO@", "JetBrainsMono-loader"]]) {
    const bytes = await readFile(join(root, `static/fonts/${name}.woff2`))
    fonts.set(token, { path: `${name}-${sha256(bytes).slice(0, 12)}.woff2`, bytes })
  }
  return fonts
}
const named = (bytes, fonts) => {
  let text = bytes.toString("utf8")
  for (const [token, { path }] of fonts) text = text.replaceAll(token, path)
  if (/@[A-Z]+@/.test(text)) throw new Error(`a font token is left unnamed: ${text.match(/@[A-Z]+@/)[0]}`)
  return Buffer.from(text)
}

const bundle = async (entry, options = {}) => {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    target: ["es2022", "chrome111", "safari16.4", "firefox115"],
    minify: true,
    legalComments: "eof",
    platform: "browser",
    ...options,
  })
  return Buffer.from(result.outputFiles[0].contents)
}

// A self-contained page's inline scripts and styles, as CSP hashes: no 'unsafe-inline' anywhere.
const inlineHashes = (html, name) => {
  if (/\son[a-z]+\s*=/i.test(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ""))) throw new Error(`${name} has an on…= attribute, which no hash can allow`)
  const hashes = (pattern) => [...html.matchAll(pattern)].map((match) => `'sha256-${sha256(match[1], "base64")}'`)
  const scripts = hashes(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)
  const styles = hashes(/<style[^>]*>([\s\S]*?)<\/style>/gi)
  return { script: scripts.join(" ") || "'none'", style: styles.join(" ") || "'none'" }
}

// The offline screen's policy allows its own inline script and style by their hashes.
const offlineOf = async () => {
  const html = await readFile(join(root, "static/offline.html"), "utf8")
  const { script, style } = inlineHashes(html, "offline.html")
  const policy = [
    "default-src 'none'",
    `script-src ${script}`,
    `style-src ${style}`,
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ")
  return { html, policy }
}

// The P3 bench (client/bench/dist/bench.html), only in a `--bench` build: one self-contained page
// whose inline code is allowed by hash. It keeps its own IndexedDB name, never the client's.
const benchOf = async () => {
  const file = process.env.LOADER_BENCH_FILE ?? join(root, "../client/bench/dist/bench.html")
  const html = await readFile(file, "utf8").catch(() => {
    throw new Error(`--bench: ${file} isn't built (pnpm -C client bench:build)`)
  })
  const { script, style } = inlineHashes(html, "bench.html")
  const policy = [
    "default-src 'none'",
    `script-src ${script} 'wasm-unsafe-eval'`,
    `style-src ${style}`,
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ")
  return { html, policy }
}

// A viewer frame's own meta policy, as Novadeck's runner reads it, becomes its header too.
const policyOf = async (html) => {
  const { pagePolicy } = await import(pathToFileURL(join(dist, "policy.mjs")).href)
  return pagePolicy(html)
}

const main = async () => {
  await rm(dist, { recursive: true, force: true })
  await mkdir(www, { recursive: true })
  await esbuild.build({ entryPoints: [join(root, "src/shared/policy.ts")], bundle: true, format: "esm", platform: "neutral", outfile: join(dist, "policy.mjs") })

  const offline = await offlineOf()
  const files = new Map()
  const put = (path, bytes, headers) => files.set(path, { bytes, headers: { ...common, ...headers } })

  const fonts = await fontsOf()
  put("/", named(await readFile(join(root, "static/index.html")), fonts), {
    "content-type": types.html,
    "content-security-policy": loaderPolicy,
    "cross-origin-opener-policy": "same-origin",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(self), microphone=(), geolocation=()",
    ...fresh,
  })
  const css = await esbuild.transform(await readFile(join(root, "static/loader.css"), "utf8"), {
    loader: "css", minifyWhitespace: true, legalComments: "inline",
  })
  put("/loader/loader.css", named(Buffer.from(css.code), fonts), { "content-type": types.css, ...fresh })
  for (const { path, bytes } of fonts.values())
    put(`/loader/fonts/${path}`, bytes, { "content-type": types.woff2, "cache-control": "public, max-age=31536000, immutable" })
  put("/loader/icon.svg", await readFile(join(root, "static/icon.svg")), { "content-type": types.svg, ...fresh })
  put("/loader/app.webmanifest", await readFile(join(root, "static/app.webmanifest")), { "content-type": types.webmanifest, ...fresh })
  put("/loader/loader.js", await bundle(join(root, "src/page/loader.ts")), { "content-type": types.js, ...fresh })
  put("/loader/scheme.js", await bundle(join(root, "src/page/scheme-boot.ts"), { format: "iife" }), { "content-type": types.js, ...fresh })
  put("/loader/qr.js", await bundle(join(root, "src/page/qr.ts")), { "content-type": types.js, ...fresh })
  put("/loader/recovery.js", await bundle(join(root, "src/page/recovery.ts")), { "content-type": types.js, ...fresh })
  put("/loader/sign-out.js", await bundle(join(root, "src/page/sign-out.ts")), { "content-type": types.js, ...fresh })
  put("/loader/rebind.js", await bundle(join(root, "src/page/rebind.ts")), { "content-type": types.js, ...fresh })
  const lazy = {
    name: "guest-failover",
    setup(build) {
      build.onResolve({ filter: /^\.\/failover\.js$/ }, () => ({ path: "/loader/failover.js", external: true }))
    },
  }
  if (!stub && clientFlag < 0) {
    put("/loader/failover.js", await bundle(join(dirname(clientEntry()), "failover.js")), { "content-type": types.js, ...fresh })
  }
  put("/client.js", await bundle(clientEntry(), { plugins: stub || clientFlag >= 0 ? [] : [lazy] }), { "content-type": types.js, ...fresh })
  if (bench) {
    const page = await benchOf()
    put("/loader/bench.html", Buffer.from(page.html), {
      "content-type": types.html,
      "content-security-policy": page.policy,
      "cross-origin-opener-policy": "same-origin",
      "x-frame-options": "DENY",
      ...fresh,
    })
  }
  const viewerFrames = []
  for (const name of (await readdir(join(root, "viewer-frames"))).sort()) {
    if (!name.endsWith(".html")) continue
    const bytes = await readFile(join(root, "viewer-frames", name))
    const hash = sha256(bytes)
    if (`${hash}.html` !== name) throw new Error(`viewer-frames/${name} hashes to ${hash}: its name must be its hash`)
    const policy = await policyOf(bytes.toString("utf8"))
    if (!policy) throw new Error(`viewer-frames/${name} says no meta policy`)
    viewerFrames.push(hash)
    put(`/loader/viewer-frame/${name}`, bytes, {
      "content-type": types.html,
      // Its meta policy, plus `sandbox allow-scripts`, which only a header can carry: the browser
      // gives it an opaque origin however it's opened, as the app's frame attribute does, so it never
      // runs on the slot's origin beside the device key (its own origin check is a second guard).
      "content-security-policy": `${policy}; sandbox allow-scripts`,
      "x-frame-options": "SAMEORIGIN",
      // Named by its contents: it never changes.
      "cache-control": "public, max-age=31536000, immutable",
    })
  }

  put(
    "/sw.js",
    await bundle(join(root, "src/sw/sw.ts"), {
      format: "iife",
      define: { __OFFLINE_HTML__: JSON.stringify(offline.html), __OFFLINE_POLICY__: JSON.stringify(offline.policy), __RELAY_POLICY__: "__ND_RELAY_POLICY_TEMPLATE__", __VIEWER_FRAMES__: JSON.stringify(viewerFrames) },
    }),
    { "content-type": types.js, ...fresh },
  )

  // The channel versions the bundled client speaks, from the bundle itself.
  const clientFile = join(dist, "client-probe.mjs")
  await writeFile(clientFile, files.get("/client.js").bytes)
  const client = await import(pathToFileURL(clientFile).href)
  const channelVersions = [...(client.channelVersions ?? [])]
  if (channelVersions.length === 0) throw new Error("the client says no channel versions")
  await rm(clientFile)

  const digest = createHash("sha256")
  for (const [path, { bytes, headers }] of [...files].sort(([a], [b]) => (a < b ? -1 : 1)))
    digest.update(`${path}\n${JSON.stringify(headers)}\n`).update(bytes)
  const meta = { commit: digest.digest("hex").slice(0, 12), channelVersions, viewerFrames, stub, bench }

  const assets = {}
  for (const [path, { bytes, headers }] of files) {
    assets[path] = { headers, base64: bytes.toString("base64") }
    await mkdir(dirname(join(www, path === "/" ? "index.html" : path)), { recursive: true })
    await writeFile(join(www, path === "/" ? "index.html" : path), bytes)
  }
  await writeFile(join(dist, "headers.json"), JSON.stringify(Object.fromEntries([...files].map(([p, f]) => [p, f.headers])), null, 2))

  await esbuild.build({
    entryPoints: [join(root, "src/serve/serve.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outfile: join(dist, "serve.js"),
    banner: { js: "// SPDX-License-Identifier: GPL-3.0-or-later\n// Generated by loader/scripts/build.mjs: don't edit." },
    plugins: [
      {
        name: "assets",
        setup(build) {
          build.onResolve({ filter: /^virtual:loader-assets$/ }, () => ({ path: "assets", namespace: "assets" }))
          build.onLoad({ filter: /.*/, namespace: "assets" }, () => ({
            contents: `export const assets = ${JSON.stringify(assets)};\nexport const meta = ${JSON.stringify(meta)};`,
            loader: "js",
          }))
        },
      },
    ],
  })
  await writeFile(join(dist, "policy-format.json"), "1\n")
  await rm(join(dist, "policy.mjs"))
  const size = (await readFile(join(dist, "serve.js"))).byteLength
  console.log(`loader ${meta.commit}${stub ? " (stub client)" : ""}${bench ? " (with bench)" : ""}: ${files.size} files, serve.js ${(size / 1024).toFixed(0)} KiB, channels ${channelVersions.join(",")}, frames ${viewerFrames.length}`)
}

await main()
