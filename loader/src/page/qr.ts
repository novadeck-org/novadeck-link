// SPDX-License-Identifier: GPL-3.0-or-later
// Scanning a pairing QR code inside the page (design §6, "iPhone home screen"): the installed app
// has no camera app to hand off to, and iOS Safari has no BarcodeDetector, so a JS decoder reads
// the camera's frames. Loaded only when someone taps "Scan a QR code".
import jsQR from "jsqr"

type Detector = { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> }

const nativeDetector = (): Detector | undefined => {
  const Native = (globalThis as { BarcodeDetector?: new (options: { formats: string[] }) => Detector }).BarcodeDetector
  try {
    return Native ? new Native({ formats: ["qr_code"] }) : undefined
  } catch {
    return undefined
  }
}

/** Shows the back camera in `into` until a QR code is read, and resolves with its text. */
export const scan = async (into: HTMLElement, signal: AbortSignal): Promise<string> => {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("this browser has no camera access")
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
  const video = document.createElement("video")
  video.playsInline = true
  video.muted = true
  video.srcObject = stream
  into.replaceChildren(video)
  const stop = () => {
    for (const track of stream.getTracks()) track.stop()
    video.remove()
  }
  signal.addEventListener("abort", stop, { once: true })
  await video.play()
  const canvas = document.createElement("canvas")
  const context = canvas.getContext("2d", { willReadFrequently: true })
  const native = nativeDetector()
  try {
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 150))
      if (video.readyState < 2 || !video.videoWidth) continue
      if (native) {
        const [code] = await native.detect(video).catch(() => [])
        if (code?.rawValue) return code.rawValue
        continue
      }
      // Scaled down: a phone camera's full frame is slow to decode and needs no more detail.
      const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight))
      canvas.width = Math.round(video.videoWidth * scale)
      canvas.height = Math.round(video.videoHeight * scale)
      context?.drawImage(video, 0, 0, canvas.width, canvas.height)
      const image = context?.getImageData(0, 0, canvas.width, canvas.height)
      const code = image && jsQR(image.data, image.width, image.height, { inversionAttempts: "dontInvert" })
      if (code?.data) return code.data
    }
    throw new DOMException("Scanning stopped", "AbortError")
  } finally {
    stop()
  }
}
