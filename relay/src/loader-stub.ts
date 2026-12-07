// SPDX-License-Identifier: AGPL-3.0-or-later
// A stand-in for @novadeck-link/loader/serve until the loader package lands: answers `/` only.
import type { Loader, LoaderAnswer } from "./front.ts";

export const loaderStub: Loader = {
  loader: { commit: "stub", channelVersions: [1] },
  serveLoader(method, pathname): LoaderAnswer {
    if (pathname !== "/" && pathname !== "/index.html") return null;
    if (method !== "GET" && method !== "HEAD") return { status: 405, headers: {}, body: null };
    return {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
      body: method === "HEAD" ? null : new TextEncoder().encode("<!doctype html><title>novadeck-link</title><p>loader stub</p>\n"),
    };
  },
};
