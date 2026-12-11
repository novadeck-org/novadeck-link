// SPDX-License-Identifier: GPL-3.0-or-later
// Pairing by scanning a QR code inside the page (design §6, the iPhone home-screen path): Chromium's
// fake camera plays a video of the QR code, and the loader's decoder reads it. Desktop Chromium on
// Linux has no BarcodeDetector, so this runs the JS decoder, as iOS Safari would.
import { chromium } from "@playwright/test"
import { expect, test } from "../steady.ts"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import QRCode from "qrcode"
// @ts-expect-error: plain JS module.
import { hostKeyA, slotA, startStub } from "../stub/server.mjs"

/** A few seconds of a still QR code for `text`, as a grayscale Y4M video Chromium can play. */
const qrVideo = (text: string): string => {
  const width = 640
  const height = 480
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" })
  const scale = Math.floor(Math.min(width, height) / (modules.size + 8))
  const left = Math.floor((width - modules.size * scale) / 2)
  const top = Math.floor((height - modules.size * scale) / 2)
  const luma = Buffer.alloc(width * height, 255)
  for (let y = 0; y < modules.size * scale; y++)
    for (let x = 0; x < modules.size * scale; x++)
      if (modules.get(Math.floor(y / scale), Math.floor(x / scale))) luma[(top + y) * width + left + x] = 0
  const chroma = Buffer.alloc((width / 2) * (height / 2) * 2, 128)
  const frames: Buffer[] = [Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`)]
  for (let i = 0; i < 30; i++) frames.push(Buffer.from("FRAME\n"), luma, chroma)
  const file = join(mkdtempSync(join(process.env["SCRATCH"] ?? tmpdir(), "qr-")), "qr.y4m")
  writeFileSync(file, Buffer.concat(frames))
  return file
}

test("pairs from a QR code read with the camera", async ({ browserName }) => {
  test.skip(browserName !== "chromium", "only Chromium has a fake camera that plays a file")
  const stub = await startStub()
  const browser = await chromium.launch({
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${qrVideo(`${stub.origin(slotA)}/#t1.${hostKeyA}.${stub.code()}`)}`],
  })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(`${stub.origin(slotA)}/`)
    await expect(page.locator("main")).toHaveAttribute("data-screen", "scan")
    await page.getByRole("button", { name: "Scan a QR code" }).click()
    // A scanned code for a computer this phone has never met is asked about, as a link is.
    await expect(page.locator("main")).toHaveAttribute("data-screen", "connect", { timeout: 20_000 })
    await page.getByRole("button", { name: "Connect" }).click()
    await page.waitForURL(/\/app\/$/, { timeout: 20_000 })
    await expect(page.locator("#app")).toHaveText("App running build-1")
  } finally {
    await browser.close()
    await stub.close()
  }
})
