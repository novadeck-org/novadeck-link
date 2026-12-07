// SPDX-License-Identifier: GPL-3.0-or-later
// End to end: the real client.js, the Node relay, and a test host on the channel library.
// `pnpm test:real` (see README.md, "Tests").
import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
  testDir: "test/real",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
})
