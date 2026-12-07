// SPDX-License-Identifier: GPL-3.0-or-later
// Bundles bench.ts into one self-contained bench/dist/bench.html (no other requests).
import { mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { build } from "esbuild"

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
const result = await build({ entryPoints: [here("./bench.ts")], bundle: true, minify: true, format: "esm", platform: "browser", target: "es2022", write: false })
const script = result.outputFiles[0]!.text.replaceAll("</script", "<\\/script")
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Novadeck link bench</title>
<style>
body{font:15px/1.4 system-ui,sans-serif;margin:16px;color:#ddd;background:#111}
h1{font-size:18px;margin:0 0 8px}table{border-collapse:collapse;width:100%;margin:12px 0}
th{text-align:left;font-weight:500;color:#aaa;padding:4px 8px 4px 0;vertical-align:top;width:40%}
td{padding:4px 0;font-variant-numeric:tabular-nums;word-break:break-word}
button{font:inherit;padding:10px 18px;margin-right:8px;border-radius:8px;border:1px solid #444;background:#222;color:#eee}
</style></head><body>
<h1>Novadeck link: crypto bench</h1>
<p id="status">Measures the tunnel's crypto on this device: about 10 s.</p>
<button id="run">Run</button><button id="copy" disabled>Copy</button>
<table id="results"></table>
<script type="module">${script}</script>
</body></html>
`
mkdirSync(here("./dist"), { recursive: true })
writeFileSync(here("./dist/bench.html"), html)
console.log(`bench/dist/bench.html ${html.length} bytes`)
