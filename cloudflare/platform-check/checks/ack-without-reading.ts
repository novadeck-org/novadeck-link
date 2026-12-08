// SPDX-License-Identifier: AGPL-3.0-or-later
// Before open mode: the receiver that acks without reading (design §3, "Backlog", last bullet;
// P5's ack-guard.js). Receipts bound a sender facing an honest receiver; they can't bound one
// that acks bytes it never read. On the open relay that is anyone running both ends of their own
// slot, and the backlog then sits in Cloudflare's buffers. This check pushes up to 2 GiB at the
// pair rate into a guest that never reads and acks what the sender has sent (never more than the
// relay forwarded), while two unrelated pairs - one in the same object, one in another slot -
// echo every 500 ms.
//
// Passes: both unrelated pairs stay open, answer every probe, and their median round trip stays
// within `rtt-factor` (3) times its baseline plus 100 ms; the lying pair itself isn't closed by
// the relay. The bill is the other half of the pass, and the script can't see it: the report names
// the window and the slots, and scripts/deploy.sh bill prints the Worker's duration and message
// counts for it, to be read against what this traffic predicts.
import { Live, MiB, Slot, expect, push, sleep, stats, type Ctx } from "../lib.ts";

async function probes(pairs: Record<string, Live>, ms: number): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = Object.fromEntries(Object.keys(pairs).map((k) => [k, []]));
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await Promise.all(Object.entries(pairs).map(([k, p]) => p.rtt(10_000).then((x) => out[k]!.push(x), () => out[k]!.push(-1))));
    await sleep(500);
  }
  return out;
}

export async function ackWithoutReading(ctx: Ctx): Promise<void> {
  const total = ctx.flags.num("mib", 2048) * MiB;
  const rate = ctx.flags.num("rate", 6);
  const factor = ctx.flags.num("rtt-factor", 3);
  const slot = new Slot(ctx.target);
  const other = new Slot(ctx.target);
  const host = await slot.hostUp();
  const a = await Live.open(slot, host, { guest: { ack: "none" } });
  a.data.binary.clear();
  const b = await Live.open(slot, host);
  const c = await Live.open(other);
  const since = new Date();
  ctx.note("slots", [slot.id, other.id]);
  ctx.note("since", since.toISOString());
  try {
    a.guest.pause();
    const base = await ctx.step("baseline round trips, 10 s", async () => {
      const p = await probes({ sameObject: b, otherSlot: c }, 10_000);
      return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, stats(v)]));
    });
    let acked = 0;
    const liar = setInterval(() => {
      // Claim what the sender has handed over, less its own buffer and a margin: never above what the relay forwarded.
      const n = a.data.sent - a.data.ws.bufferedAmount - MiB;
      if (a.guest.open && n >= acked + 262144) {
        a.guest.ws.send("ack " + n);
        acked = n;
      }
    }, 100);
    const during: Record<string, number[]> = { sameObject: [], otherSlot: [] };
    let pushing = true;
    const probing = (async () => {
      while (pushing) {
        const p = await probes({ sameObject: b, otherSlot: c }, 5000);
        for (const k of Object.keys(p)) during[k]!.push(...p[k]!);
      }
    })();
    const t0 = Date.now();
    const sent = await ctx.step(`push ${total / MiB} MiB at ${rate} MiB/s into a receiver that acks without reading`, async () => {
      const n = await push(a.data, total, rate, () => !a.guest.open);
      return { sentMiB: Math.round(n / MiB), seconds: Math.round((Date.now() - t0) / 1000), liarAckedMiB: Math.round(acked / MiB), lyingPairEnds: a.ends() };
    });
    pushing = false;
    await probing;
    clearInterval(liar);
    await ctx.step("the lying pair was carried, not closed", async () => {
      expect(a.alive, `the relay closed the lying pair: ${JSON.stringify(a.ends())}. That is allowed by the design but not expected: read it`);
      return { sentMiB: sent.sentMiB };
    });
    await ctx.step("unrelated pairs kept their latency", async () => {
      const r: Record<string, unknown> = {};
      for (const k of Object.keys(during)) {
        const d = during[k]!;
        const timeouts = d.filter((x) => x < 0).length;
        const s = stats(d.filter((x) => x >= 0));
        const b0 = (base as Record<string, { p50: number }>)[k]!;
        expect(timeouts === 0, `${k}: ${timeouts} of ${d.length} probes timed out`);
        expect(s.p50 <= factor * b0.p50 + 100, `${k}: median ${s.p50} ms against baseline ${b0.p50} ms (allowed ${factor}x + 100 ms)`);
        r[k] = s;
      }
      expect(b.alive && c.alive, "an unrelated pair closed: " + JSON.stringify([b.ends(), c.ends()]));
      return r;
    });
  } finally {
    ctx.note("until", new Date().toISOString());
    a.stop();
    b.stop();
    c.stop();
    host.vanish();
  }
}
