// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
  testDir: "test/e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    // WebKit needs system libraries (libavif16) that not every machine has: opt in with PW_WEBKIT=1.
    ...(process.env["PW_WEBKIT"] ? [{ name: "webkit", use: { ...devices["Desktop Safari"] } }] : []),
  ],
})
