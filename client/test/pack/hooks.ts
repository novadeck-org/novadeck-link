// SPDX-License-Identifier: GPL-3.0-or-later
// `node --import ./test/pack/hooks.ts`: imports of the public entries in src/ resolve to the packed
// package installed in LINK_PACKED (see entries.ts), and each one is logged to redirects.log there,
// so run.ts can tell the test files' own processes took the hook too. Without LINK_PACKED it
// changes nothing.
import { appendFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { entries, packed } from "./entries.ts"

const project = packed()
if (project !== null) {
  const parentURL = pathToFileURL(join(project, "package.json")).href
  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context)
      if (!resolved.url.startsWith("file:")) return resolved
      const target = entries[fileURLToPath(resolved.url)]
      if (target === undefined) return resolved
      appendFileSync(join(project, "redirects.log"), `${process.pid} ${target}\n`)
      return next(target, { ...context, parentURL })
    },
  })
}
