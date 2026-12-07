// SPDX-License-Identifier: GPL-3.0-or-later
// Adds a released Novadeck viewer-frame.html to the frames the relay serves (design §6, the
// rollout rule): `node scripts/add-frame.mjs <path to viewer-frame.html>`. It's stored under its
// SHA-256, the name the host's manifest gives it; frames already here stay for older computers.
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const source = process.argv[2]
if (!source) {
  console.error("usage: node scripts/add-frame.mjs <viewer-frame.html>")
  process.exit(1)
}
const bytes = await readFile(source)
const hash = createHash("sha256").update(bytes).digest("hex")
await writeFile(join(dirname(fileURLToPath(import.meta.url)), "../viewer-frames", `${hash}.html`), bytes)
console.log(`viewer-frames/${hash}.html`)
