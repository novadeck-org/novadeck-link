// SPDX-License-Identifier: GPL-3.0-or-later
// After tsc: point the relative `.ts` specifiers tsc keeps in declaration files at the emitted
// `.js`, and give every emitted file the licence line (tsc drops comments from declarations, and
// from a module whose first statement was a type-only import it elided).
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const spdx = "// SPDX-License-Identifier: GPL-3.0-or-later\n"

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".js") ? [path] : []
  })
const emitted = walk(process.argv[2] ?? "dist").flatMap((js) => [js, js.replace(/\.js$/, ".d.ts")])

for (const file of emitted) {
  const text = readFileSync(file, "utf8")
  let fixed = file.endsWith(".d.ts") ? text.replace(/(from\s+["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3") : text
  if (!fixed.startsWith(spdx)) fixed = spdx + fixed
  if (fixed !== text) writeFileSync(file, fixed)
}
