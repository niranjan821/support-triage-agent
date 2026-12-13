// scheduleAdvance: "advance this run soon, somewhere". The one place that changes at deploy time:
// - now (local): advance it in the background in this process
// - Cloud Run: add a Cloud Tasks job that calls the server, which retries on failure
// Triggers are at-least-once: the lease claim makes a repeat harmless.
// Design: docs/design/pausable-runs.md, "Who picks up a run".
import type { Db } from "../db/client.js";
import { advanceRun, type AdvanceDeps } from "./advance.js";
import type { Run } from "./types.js";

export type Schedule = (runId: string) => void;

export function localScheduler(
  db: Db,
  deps: AdvanceDeps,
  onError: (runId: string, err: unknown) => void = defaultOnError,
  /** Called when an advance returns: the run as saved, or null if another runner had it. */
  onAdvanced: (runId: string, run: Run | null) => void = () => {},
) {
  const running = new Map<string, Promise<void>>();
  const scheduleAdvance: Schedule = (runId) => {
    if (running.has(runId)) return; // already advancing here; the claim would refuse a second one anyway
    const job = advanceRun(db, runId, deps)
      .then((run) => onAdvanced(runId, run))
      .catch((err) => onError(runId, err)) // saved as last_error by advanceRun; the sweep retries it
      .finally(() => running.delete(runId));
    running.set(runId, job);
  };
  /** Wait until every scheduled run has stopped (for tests and shutdown). */
  const idle = async () => {
    while (running.size) await Promise.all(running.values());
  };
  return { scheduleAdvance, idle };
}

const defaultOnError = (runId: string, err: unknown) => console.error(`[schedule] run ${runId} failed:`, err instanceof Error ? err.message : err);
