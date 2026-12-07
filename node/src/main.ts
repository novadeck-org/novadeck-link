// SPDX-License-Identifier: AGPL-3.0-or-later
// `node src/main.ts`: settings from the environment (PROTOCOL.md §1.12), plus PORT, HOST, STATE_DIR.
import { loader } from "#loader";
import { startRelay } from "./server.ts";

const relay = await startRelay({
  env: process.env,
  loader,
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? "127.0.0.1",
});
process.stdout.write(`novadeck-link relay listening on ${relay.port} (${relay.settings.mode}, ${relay.settings.layout}${relay.settings.configured ? "" : ", unconfigured"})\n`);
const stop = () => void relay.close().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
