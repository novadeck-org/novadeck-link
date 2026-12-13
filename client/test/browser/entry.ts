// SPDX-License-Identifier: GPL-3.0-or-later
// Runs in Chromium (bundled by run.ts): the device key in real IndexedDB and WebCrypto, with the
// simulated relay and host inside the page.
import { p256 } from "@noble/curves/nist.js"
import { trackStorage } from "../idb-clock.ts"

import { utf8 } from "../../src/bytes.ts"
import { deleteStorage, databaseName, schemaVersion } from "../../src/guest/store.ts"
import { drive, pair, slot, world } from "../fixture.ts"
import { dismissWarning, updatePins, reloadPins, singletonWarning, warningAfterReload, rows, clearOlderStore } from "./pins.ts"
import { openGuest } from "../../src/guest/index.ts"
import { onPinsChanged, readSlot } from "../../src/guest/pin-store.ts"
import { attempts, dropFirst, finishReader, startReader, link } from "./reader.ts"
import { pool } from "./pool.ts"

trackStorage()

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
  pool,
  attempts, startReader, dropFirst, finishReader,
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
  updatePins, clearOlderStore,
  async reloadPins() {
    const result = await reloadPins()
    return { ...result, key: await describeKey(result.key) }
  },
  async pair() {
    await deleteStorage()
    const w = world()
    const guest = await openGuest(link(w))
    const device = await pair(w, guest)
    const again = await openGuest(link(w))
    const connection = await drive(w.clock, again.connect())
    const reply = new Promise(resolve => connection.channel.listen(resolve))
    connection.channel.send(JSON.stringify({ token: connection.token }))
    const answer = JSON.parse(await drive(w.clock, reply) as string)
    const runnerId = (await again.hosts())[0]!.runnerId!
    await connection.acceptWire({ channel: connection.channel, deviceId: device.id, runnerId })
    connection.channel.close()
    const [record] = await rows()
    return {
      device: device.id,
      wire: answer,
      pinned: (await readSlot(slot)) !== undefined,
      stored: record?.id,
      state: record?.state,
      key: record ? await describeKey(record) : null,
    }
  },
  async afterReload() {
    const records = await rows()
    const databases = await indexedDB.databases()
    return {
      ids: records.map((r) => r.id),
      key: records[0] ? await describeKey(records[0]) : null,
      pinned: (await readSlot(slot)) !== undefined,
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
    await deleteStorage()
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
