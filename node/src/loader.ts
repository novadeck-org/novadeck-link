// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the loader's files come from: @novadeck-link/loader/serve once it's in this workspace,
// LOADER_MODULE (a path to a built serve.js) to try another build, else a stub that answers `/`.
import { pathToFileURL } from "node:url";
import { loaderStub, type Loader } from "@novadeck-link/relay";

async function load(): Promise<Loader> {
  const path = process.env.LOADER_MODULE;
  const spec = path ? pathToFileURL(path).href : "@novadeck-link/loader/serve";
  try {
    const m = (await import(spec)) as Loader;
    if (typeof m.serveLoader === "function" && m.loader) return { loader: m.loader, serveLoader: m.serveLoader };
  } catch (e) {
    if (path) throw e;
  }
  return loaderStub;
}

export const loader: Loader = await load();
