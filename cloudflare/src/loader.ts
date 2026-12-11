// SPDX-License-Identifier: AGPL-3.0-or-later
// The loader's files, bundled into the Worker (build it first: `pnpm -r build`). The Worker serves
// the stub instead only when the LOADER_STUB setting is "1".
import { configureLoader } from "@novadeck-link/loader/serve";
import type { Loader } from "@novadeck-link/relay";

let cached: { raw: unknown; loader: Promise<Loader> } | undefined;
export const loaderFor = (raw: unknown): Promise<Loader> => {
  if (!cached || cached.raw !== raw) cached = { raw, loader: configureLoader(raw) };
  return cached.loader;
};
