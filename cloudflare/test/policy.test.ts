// SPDX-License-Identifier: AGPL-3.0-or-later
// The same policy contract through wrangler's real Cloudflare Worker front.
process.env.RELAY_TARGET = "cloudflare";
await import("../../node/test/policy.test.ts");
