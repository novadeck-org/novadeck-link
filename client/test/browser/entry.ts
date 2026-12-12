// SPDX-License-Identifier: GPL-3.0-or-later
// Runs in Chromium (bundled by run.ts): the device key in real IndexedDB and WebCrypto, with the
// simulated relay and host inside the page.
import { p256 } from "@noble/curves/nist.js"

import { utf8 } from "../../src/bytes.ts"
import { deleteStorage, indexedDbStorage, databaseName, schemaVersion } from "../../src/guest/store.ts"
import { drive, origin, pair, slot, wire, world } from "../fixture.ts"
import { dismissWarning, migratePins, reloadPins, singletonWarning, warningAfterReload } from "./pins.ts"
import { onPinsChanged, readSlot } from "../../src/guest/pin-store.ts"

const describeKey = async (record: { privateKey: CryptoKey; publicKey: Uint8Array }) => {
  const k = record.privateKey
  let exported = "refused"
  try {
    await crypto.subtle.exportKey("pkcs8", k)
    exported = "exported"
  } catch {}
  const message = utf8("wire-proof-check")
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, message))
  return {
    isCryptoKey: k instanceof CryptoKey,
    type: k.type,
    extractable: k.extractable,
    algorithm: (k.algorithm as EcKeyAlgorithm).namedCurve,
    usages: [...k.usages],
    exported,
    verifies: p256.verify(signature, message, record.publicKey, { lowS: false, prehash: true }),
  }
}

const phases = {
  singletonWarning,
  warningAfterReload,
  dismissWarning,
  observe() {
    const stop = onPinsChanged(() => {
      void readSlot(slot).then((current) => {
        if (current?.dropped.size === 1) {
          stop()
          document.title = "observed " + current.live.size
        }
      })
    })
  },
  migratePins,
  async reloadPins() {
    const result = await reloadPins()
    return { ...result, key: await describeKey(result.key) }
  },
  async pair() {
    await deleteStorage()
    const w = world()
    const storage = indexedDbStorage()
    const { guest } = await w.guest({ storage })
    const device = await pair(w, guest)
    // A second guest on the same database, as a reload would make: it proves with the stored key.
    const again = await w.guest({ storage })
    const { received } = await wire(w, again.guest)
    const [record] = await storage.devices(origin)
    return {
      device: device.id,
      wire: JSON.parse(received[0] as string),
      pinned: (await storage.getPin(slot)) !== undefined,
      stored: record?.id,
      state: record?.state,
      key: record ? await describeKey(record) : null,
    }
  },
  async afterReload() {
    const storage = indexedDbStorage()
    const records = await storage.devices(origin)
    const databases = await indexedDB.databases()
    return {
      ids: records.map((r) => r.id),
      key: records[0] ? await describeKey(records[0]) : null,
      pinned: (await storage.getPin(slot)) !== undefined,
      version: databases.find((d) => d.name === databaseName)?.version,
      expectedVersion: schemaVersion,
    }
  },
  async signed() {
    const w = world()
    const statement = utf8('novadeck-web-build/1\n{ "version": "1.2.3" }\n')
    const manifest = utf8(JSON.stringify(w.runner.manifest(), null, 2) + "\n")
    w.runner.bootstrap.signed = () => ({ statement, manifest })
    let checked = false
    let fileBeforeHook = false
    w.runner.bootstrap.file = (_device, path) => {
      if (!checked) fileBeforeHook = true
      return w.runner.files.get(path)
    }
    const { guest } = await w.guest()
    await pair(w, guest)
    const build = await drive(w.clock, guest.fetchBuild({ onManifest: async envelope => {
      if (!envelope || atob(envelope.statement) !== new TextDecoder().decode(statement) ||
          atob(envelope.manifest) !== new TextDecoder().decode(manifest)) throw new Error("changed signed bytes")
      await Promise.resolve()
      checked = true
    } }))
    return { checked, fileBeforeHook, files: build.files.size, id: build.manifest.build }
  },
  async wipe() {
    await deleteStorage()
    const databases = await indexedDB.databases()
    return { left: databases.map((d) => d.name).filter((n) => n === databaseName) }
  },
}

;(globalThis as { linkCheck?: unknown }).linkCheck = (phase: keyof typeof phases) => phases[phase]()
void drive
