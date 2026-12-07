// SPDX-License-Identifier: AGPL-3.0-or-later
// The loader's files, bundled into the Worker (build it first: `pnpm -r build`). The Worker serves
// the stub instead only when the LOADER_STUB setting is "1".
import { loader as meta, serveLoader } from "@novadeck-link/loader/serve";
import type { Loader } from "@novadeck-link/relay";

export const loader: Loader = { loader: meta, serveLoader };
