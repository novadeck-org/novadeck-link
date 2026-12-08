// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Ctx } from "../lib.ts";
import { ackWithoutReading } from "./ack-without-reading.ts";
import { deployDeferred, deployForced, rollback } from "./deploys.ts";
import { drain } from "./drain.ts";
import { halfOpen } from "./half-open.ts";
import { secretChange } from "./secret-change.ts";
import { slowReceiver } from "./slow-receiver.ts";

export interface Check {
  name: string;
  /** One line for `run.ts list`. */
  about: string;
  /** Deploys in the middle, so it needs --env-file or --deployer. */
  deploys: boolean;
  run(ctx: Ctx): Promise<void>;
}

export const checks: Check[] = [
  { name: "half-open", about: "a vanished or frozen half of a pair, and a host that goes silent then recovers", deploys: false, run: halfOpen },
  { name: "slow-receiver", about: "a receiver paused 30 s across hibernation, phone and host side: overrun closes, an honest resume doesn't", deploys: false, run: slowReceiver },
  { name: "ack-without-reading", about: "a receiver that acks what it never read, up to 2 GiB: unrelated pairs keep their latency", deploys: false, run: ackWithoutReading },
  { name: "deploy-deferred", about: "a routine (deferred) deploy: hibernated pairs survive, busy ones drop at the reset", deploys: true, run: deployDeferred },
  { name: "deploy-forced", about: "a forced deploy: busy pairs drop at once, hibernated ones survive", deploys: true, run: deployForced },
  { name: "rollback", about: "a rollback is a deploy that goes back one build", deploys: true, run: rollback },
  { name: "drain", about: "drain per class: busy pair with a pending guest, hibernated pair, waiter, control-only host", deploys: true, run: drain },
  { name: "secret-change", about: "owner secret changed under a host on a hibernated slot and on a busy one", deploys: true, run: secretChange },
];

export const byName = (n: string): Check | undefined => checks.find((c) => c.name === n);
