// The safety net: finds work that nothing else will pick up, and schedules it.
// Nothing happens by itself when time passes (Cloud Run scales to zero), so something
// must come looking. Locally: on server start and on a timer. On Cloud Run: Cloud Scheduler
// calls it every few minutes.
//
//   1. expire overdue approvals; runs whose turn is now settled go back to 'running'
//   2. end runs that used up their attempts (failed, with the last error)
//   3. schedule every run that should be advancing but isn't (no lease, or an expired one)
//
// Design: docs/design/pausable-runs.md, "Who picks up a run" and "Expiry".
import type { Db } from "../db/client.js";
import { expireApprovals } from "./approvals.js";
import type { Schedule } from "./schedule.js";
import { findStuckRuns, giveUpOnRuns, MAX_ATTEMPTS } from "./store.js";

export interface SweepResult {
  expiredApprovals: number;
  gaveUp: string[];
  scheduled: string[];
}

export async function sweep(db: Db, schedule: Schedule, opts: { maxAttempts?: number } = {}): Promise<SweepResult> {
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  const { expired } = await expireApprovals(db);
  const gaveUp = await giveUpOnRuns(db, maxAttempts);
  const scheduled = await findStuckRuns(db, maxAttempts); // includes runs just resumed by an expiry
  for (const id of scheduled) schedule(id);
  return { expiredApprovals: expired, gaveUp, scheduled };
}
