// SPDX-License-Identifier: AGPL-3.0-or-later
// A slow receiver paused for 30 s across hibernation, each way (design §8; PROTOCOL §1.7 receipts).
// P5's slow.js and slow-resume.js, on r1's receipts. Phone: the guest stops reading. Host: the
// data socket does. Per direction:
//   overrun: the sender puts 3 MiB (under the 4 MiB cap) into the paused receiver, waits out the
//     pause (the object hibernates; its counters live in the attachments), then sends 2 MiB more.
//     The relay must close the pair `4006 backlog` - which it can only do if the counters survived.
//   resume: the same 3 MiB, the pause, then the receiver resumes and reads on, acking per 256 KiB.
//     It must get every byte, the pair must stay up, and 3 MiB more must pass after.
// An unrelated pair in the same slot is probed before the traffic and after the pause, never during
// it: the object is idle for the whole pause (no events, so it can hibernate), which is what makes
// "the counters survive hibernation" a real test.
import { Live, MiB, Slot, expect, push, sleep, until, stats, type Ctx, type Sock } from "../lib.ts";

type Way = "phone" | "host";

async function scenario(ctx: Ctx, way: Way, resume: boolean): Promise<Record<string, unknown>> {
  const pauseS = ctx.flags.num("pause", 30);
  const slot = new Slot(ctx.target);
  const host = await slot.hostUp();
  const a = await Live.open(slot, host);
  const b = await Live.open(slot, host);
  const sender: Sock = way === "phone" ? a.data : a.guest;
  const receiver: Sock = way === "phone" ? a.guest : a.data;
  // The pair under test isn't an echo: take the echo handler off its data side.
  a.data.binary.clear();
  expect(ctx.local || pauseS >= 15, `--pause ${pauseS}: an object needs about 15 s idle to hibernate; use 15 or more`);
  const probe: number[] = [];
  try {
    for (let i = 0; i < 3; i++) probe.push(await b.rtt(10_000).catch(() => -1));
    receiver.pause();
    const first = 48 * 65535; // 3 MiB less 48 bytes
    await push(sender, first, 4);
    expect(await until(() => sender.ws.bufferedAmount === 0, 15_000), "the sender's own buffer never drained");
    // The whole slot is idle now: nothing is sent or probed until the pause is over.
    await sleep(pauseS * 1000);
    if (!resume) {
      expect(sender.open, `the pair closed during the pause: ${JSON.stringify(a.ends())}`);
      const t0 = Date.now();
      await push(sender, 2 * MiB, 4, () => !sender.open);
      const c = await sender.closedWithin(15_000);
      expect(c, "the pair was not closed after 5 MiB went unacked: the receipt counters did not survive the pause");
      expect(c.code === 4006 && c.reason.startsWith("backlog"), `closed ${c.code} ${c.reason}, want 4006 backlog`);
      receiver.resume();
      const r = await receiver.closedWithin(10_000);
      expect(r && r.code === 4006, `the paused receiver then saw ${r ? r.code + " " + r.reason : "nothing"}, want 4006`);
      return { closedAfterMs: c.at - t0, reason: c.reason, unrelated: await unrelated(probe, b), receiverGot: receiver.received, slotIdleDuringPauseS: pauseS };
    }
    receiver.resume();
    const ok = await until(() => receiver.received >= first, 30_000);
    expect(ok, `the receiver got ${receiver.received} of ${first} bytes after resuming`);
    expect(a.alive, `the pair closed on resume: ${JSON.stringify(a.ends())}`);
    const more = 48 * 65535;
    await push(sender, more, 4);
    expect(await until(() => receiver.received >= first + more, 30_000), `after resuming, the receiver got ${receiver.received} of ${first + more}`);
    expect(a.alive, `the pair closed after resume: ${JSON.stringify(a.ends())}`);
    return { gotBytes: receiver.received, slotIdleDuringPauseS: pauseS, unrelated: await unrelated(probe, b) };
  } finally {
    a.stop();
    b.stop();
    host.vanish();
  }
}

async function unrelated(probe: number[], b: Live): Promise<Record<string, unknown>> {
  const last = await b.rtt().catch(() => -1);
  expect(last >= 0, "the unrelated pair no longer answers");
  const bad = probe.filter((x) => x < 0).length;
  expect(bad === 0, `${bad} of ${probe.length} echo probes on the unrelated pair (before the traffic) timed out`);
  return stats(probe);
}

export async function slowReceiver(ctx: Ctx): Promise<void> {
  for (const way of ["phone", "host"] as const) {
    await ctx.step(`${way} paused, overrun`, () => scenario(ctx, way, false));
    await ctx.step(`${way} paused, honest resume`, () => scenario(ctx, way, true));
  }
}
