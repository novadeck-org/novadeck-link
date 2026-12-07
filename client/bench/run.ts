// SPDX-License-Identifier: GPL-3.0-or-later
// Runs bench/dist/bench.html in headless Chromium (served by request routing: no port) and prints
// the numbers, for comparison with a phone.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { chromium } from "playwright"

const html = readFileSync(fileURLToPath(new URL("./dist/bench.html", import.meta.url)), "utf8")
const browser = await chromium.launch()
try {
  const context = await browser.newContext()
  await context.route("https://bench.test/**", (route) => route.fulfill({ contentType: "text/html", body: html }))
  const page = await context.newPage()
  await page.goto("https://bench.test/loader/bench.html?auto")
  await page.waitForFunction(() => "benchResults" in globalThis, undefined, { timeout: 120_000 })
  const results = (await page.evaluate(() => (globalThis as unknown as { benchResults: Record<string, string> }).benchResults)) as Record<string, string>
  for (const [k, v] of Object.entries(results)) console.log(`${k}: ${v}`)
  await page.screenshot({ path: process.argv[2] ?? fileURLToPath(new URL("./dist/bench.png", import.meta.url)), fullPage: true })
} finally {
  await browser.close()
}
