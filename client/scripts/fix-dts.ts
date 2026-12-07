// SPDX-License-Identifier: GPL-3.0-or-later
// tsc keeps relative `.ts` specifiers in declaration files; point them at the emitted `.js`.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".d.ts") ? [path] : []
  })

for (const file of walk(process.argv[2] ?? "dist")) {
  const text = readFileSync(file, "utf8")
  const fixed = text.replace(/(from\s+["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3")
  if (fixed !== text) writeFileSync(file, fixed)
}
