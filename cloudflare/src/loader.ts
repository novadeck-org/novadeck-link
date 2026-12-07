// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the loader's files come from. Becomes `export * from "@novadeck-link/loader/serve"` once the
// loader package is in this workspace (a Worker can't choose at run time).
export { loaderStub as loader } from "@novadeck-link/relay";
