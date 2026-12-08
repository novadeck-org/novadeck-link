// SPDX-License-Identifier: AGPL-3.0-or-later
// Before open mode: the receiver that acks without reading (design §3, "Backlog", last bullet;
// P5's ack-guard.js). Receipts bound a sender facing an honest receiver; they can't bound one
// that acks bytes it never read. On the open relay that is anyone running both ends of their own
// slot, and the backlog then sits in Cloudflare's buffers. This check pushes up to 2 GiB at the
// pair rate into a guest that never reads and acks what the sender's socket has written, less a
// margin that covers what can still be in flight: twice the rate times the measured round trip
// (p95 of the baseline), at least 1 MiB (`--ack-margin` MiB sets it). The relay's backlog cap is
// 4 MiB, so the margin can't be larger without the relay closing the pair `4006 backlog` itself:
// if the measured round trip needs more than 3 MiB, the check stops as inconclusive and asks for a
// lower `--rate`, which is the pacing below the uplink. While two unrelated pairs - one in the same object, one in another slot -
// echo every 500 ms.
//
// Passes: both unrelated pairs stay open, answer every probe, and their median round trip stays
// within `rtt-factor` (3) times its baseline plus 100 ms; the lying pair itself isn't closed by
// the relay. The bill is the other half of the pass, and the script can't see it: the report says
// `billPending: true` and carries the exact `deploy.sh bill` command for the window and the slots;
// its output (duration and message counts) is read against what this traffic predicts. `ok: true`
// without that read is not a full pass. If the relay closes the pair `4006 ack`, the check says
// "inconclusive: possible ack overshoot" (the liar may have outrun the relay), not an open-mode blocker.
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
    const p95 = Math.max(...Object.values(base as Record<string, { p95: number }>).map((x) => x.p95));
    const margin = ctx.flags.has("ack-margin") ? ctx.flags.num("ack-margin", 1) * MiB : Math.max(MiB, Math.ceil(2 * rate * MiB * (p95 / 1000)));
    expect(margin <= 3 * MiB, `inconclusive: the baseline round trip (p95 ${p95} ms) at ${rate} MiB/s leaves ${(margin / MiB).toFixed(1)} MiB in flight, more than a safe ack margin under the relay's 4 MiB cap: lower --rate`);
    ctx.note("ackMarginMiB", margin / MiB);
    let acked = 0;
    const liar = setInterval(() => {
      // Claim what has left the sender's socket, less a margin above any kernel send buffer or network queue:
      // never above what the relay can have forwarded.
      const wire = (a.data.ws as unknown as { _socket?: { bytesWritten: number } })._socket?.bytesWritten ?? 0;
      const n = Math.min(a.data.sent - a.data.ws.bufferedAmount, wire) - margin;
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
      const ack = [a.guest.info, a.data.info].some((i) => i?.code === 4006 && i.reason.startsWith("ack"));
      expect(!ack, `inconclusive: possible ack overshoot: the relay closed the pair 4006 ack ${JSON.stringify(a.ends())}; the liar may have acked more than the relay forwarded (uplink slower than expected?). Rerun with a larger --ack-margin or a lower --rate before reading it as a finding`);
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
    const until = new Date().toISOString();
    ctx.note("until", until);
    ctx.note("billPending", true);
    ctx.note("billCommand", `bash cloudflare/platform-check/scripts/deploy.sh <env-file> bill ${since.toISOString()} ${until} ${slot.id},${other.id}`);
    a.stop();
    b.stop();
    c.stop();
    host.vanish();
  }
}
