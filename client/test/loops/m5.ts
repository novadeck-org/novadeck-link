// SPDX-License-Identifier: GPL-3.0-or-later
// Review M5: loops window.test.ts's "control frames between fragments" scenario and dumps the
// relay's counters on any relay close. `node test/loops/m5.ts <runs> <dump file>`.
import { appendFileSync } from "node:fs"

import { resetPhone } from "../node-page.ts"
import { pair, wire, world } from "../fixture.ts"
import { kbit } from "../sim.ts"

const runs = Number(process.argv[2] ?? 50)
const dump = process.argv[3] ?? "m5-dump.jsonl"
let failures = 0
for (let run = 0; run < runs; run++) {
  resetPhone()
  const w = world({ uplink: kbit(1000), downlink: kbit(1000) })
  const { guest } = await w.guest()
  await pair(w, guest)
  const { c, received } = await wire(w, guest)
  const p = w.relay.pairs.at(-1)!
  c.channel.send(`one ${5 * 1024 * 1024}`)
  for (let t = 0; t < 200 && !received.some((d) => d instanceof ArrayBuffer) && p.stats.closed === null; t++) await w.clock.advance(1000)
  if (p.stats.closed !== null || !received.some((d) => d instanceof ArrayBuffer)) {
    failures++
    appendFileSync(
      dump,
      JSON.stringify({
        run,
        now: w.clock.now(),
        closed: p.stats.closed,
        toGuest: { forwarded: p.toGuest.forwarded, acked: p.toGuest.acked },
        toHost: { forwarded: p.toHost.forwarded, acked: p.toHost.acked },
        guestAcks: p.stats.guestAcks.slice(-30),
        hostWrites: p.stats.hostWrites.slice(-80),
        guestWrites: p.stats.guestWrites.slice(-80),
        flow: p.flow,
      }) + "\n",
    )
  }
}
console.log(`m5: ${runs} runs, ${failures} failures`)
