// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the loader's files come from: @novadeck-link/loader/serve (build it first: `pnpm -r build`).
// LOADER_MODULE (a path to a built serve.js) tries another build. LOADER_STUB=1 serves a stub that
// answers `/` only; it is never a silent fallback, so a broken loader build fails to start.
import { pathToFileURL } from "node:url";
import { loaderStub, type Loader } from "@novadeck-link/relay";

async function load(): Promise<Loader> {
  if (process.env.LOADER_STUB === "1") return loaderStub;
  const path = process.env.LOADER_MODULE;
  const m = (await import(path ? pathToFileURL(path).href : "@novadeck-link/loader/serve")) as { configureLoader(raw: unknown): Promise<Loader> };
  if (typeof m.configureLoader !== "function") throw new Error(`not a loader module: ${path ?? "@novadeck-link/loader/serve"}`);
  return m.configureLoader(process.env.RELAY_POLICY);
}

export const loader: Loader = await load();
