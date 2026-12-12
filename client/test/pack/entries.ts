// SPDX-License-Identifier: GPL-3.0-or-later
// The library's public entries: each source file and the package specifier a consumer imports it
// by. With LINK_PACKED set to a project that installed the packed tarball, the tests import these
// from there instead of from src/ (Node through hooks.ts, the browser bundle through run.ts's
// plugin), so the suite runs against what `npm pack` ships. Simulators inject their clock and
// memory store through the internal engine. Exercise that installed implementation too.
import { fileURLToPath } from "node:url"

export const entries: Readonly<Record<string, string>> = {
  [fileURLToPath(new URL("../../src/guest/engine.ts", import.meta.url))]: "./node_modules/@novadeck/link-client/dist/guest/engine.js",
  [fileURLToPath(new URL("../../src/index.ts", import.meta.url))]: "@novadeck/link-client",
  [fileURLToPath(new URL("../../src/host/index.ts", import.meta.url))]: "@novadeck/link-client/host",
  [fileURLToPath(new URL("../../src/guest/index.ts", import.meta.url))]: "@novadeck/link-client/guest",
}

/** The installed project's folder, or null to test the source. */
export const packed = (): string | null => process.env["LINK_PACKED"] || null
