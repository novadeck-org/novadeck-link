// SPDX-License-Identifier: AGPL-3.0-or-later
// RELAY_TARGET=cloudflare: run the Cloudflare build under `wrangler dev`, locally.
import type { ChildProcess } from "node:child_process";

export async function launchWrangler(_env: Record<string, string>, _stateDir: string): Promise<{ child: ChildProcess; port: number }> {
  throw new Error("the Cloudflare target isn't wired yet");
}
