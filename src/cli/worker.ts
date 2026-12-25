// npm run sweep     one pass of the sweep, advancing what it finds, then exit
// npm run worker    sweep every few seconds and advance what it finds, until Ctrl+C
//
// The worker is the local stand-in for the deployed system: on Cloud Run, Cloud Scheduler
// calls the sweep and Cloud Tasks delivers each advance. Here one process does both.
// Ctrl+C stops it taking new work and lets runs in progress finish; a second Ctrl+C (or
// closing the window) stops it at once, which is the crash demo: the lease runs out and
// the next worker continues the run from its last checkpoint.
import type { AdvanceDeps } from "../runs/advance.js";
import { localScheduler } from "../runs/schedule.js";
import { sweep, type SweepResult } from "../runs/sweep.js";
import type { Run } from "../runs/types.js";
import { withConnection, type CliContext, type ExitCode, type Out } from "./context.js";
import { c, statusLabel } from "./format.js";

export const WORKER_INTERVAL_SECONDS = Number(process.env.WORKER_INTERVAL_SECONDS ?? 10);

export async function sweepCommand(ctx: CliContext): Promise<ExitCode> {
  const { db, out } = ctx;
  const found: string[] = [];
  const result = await sweep(db, (id) => found.push(id));
  printSweep(out, result);
  if (!found.length) return 0;
  // Only connect the model and tools when there is something to advance.
  await withConnection(ctx, async (deps) => {
    const scheduler = localScheduler(db, deps, onError(out), onAdvanced(out));
    for (const id of found) scheduler.scheduleAdvance(id);
    await scheduler.idle();
  });
  return 0;
}

export interface Worker {
  /** One sweep. Skipped (returns null) if the previous one is still going. */
  tick(): Promise<SweepResult | null>;
  /** Stop sweeping and wait for the runs in progress to finish. */
  stop(): Promise<void>;
}

/**
 * Start sweeping every intervalMs. The first sweep runs at once.
 * Pass `scheduler` to share one with other code in the process (the API server does), so a
 * run is never advanced twice at once here; otherwise the worker makes its own.
 */
export function startWorker(
  ctx: Pick<CliContext, "db" | "out">,
  deps: AdvanceDeps,
  opts: { intervalMs: number; scheduler?: ReturnType<typeof localScheduler> },
): Worker {
  const { db, out } = ctx;
  const scheduler = opts.scheduler ?? localScheduler(db, deps, onError(out), onAdvanced(out));
  let current: Promise<SweepResult> | null = null;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const tick = async () => {
    if (current) return null;
    current = sweep(db, (id) => {
      out(c.cyan(`→ advancing ${id}`));
      scheduler.scheduleAdvance(id);
    });
    try {
      const result = await current;
      printSweep(out, result, { quiet: true });
      return result;
    } finally {
      current = null;
    }
  };
  const loop = async () => {
    await tick().catch((err) => out(c.red(`sweep failed: ${err instanceof Error ? err.message : err}`)));
    if (!stopped) timer = setTimeout(loop, opts.intervalMs);
  };
  void loop();

  return {
    tick,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await current?.catch(() => {});
      await scheduler.idle();
    },
  };
}

export async function workerCommand(ctx: CliContext, opts: { intervalSeconds?: number } = {}): Promise<ExitCode> {
  const { out } = ctx;
  const seconds = opts.intervalSeconds ?? WORKER_INTERVAL_SECONDS;
  await withConnection(ctx, async (deps) => {
    out(`${c.bold("Worker")} sweeping every ${seconds}s ${c.dim(`(${ctx.db.engine}). Ctrl+C to stop after the runs in progress, twice to stop now.`)}`);
    const worker = startWorker(ctx, deps, { intervalMs: seconds * 1000 });
    await new Promise<void>((resolve) => {
      let stopping = false;
      const onSignal = () => {
        if (stopping) {
          out(c.red("Stopping now. Runs in progress keep their lease until it runs out; the next worker takes them over."));
          process.exit(130);
        }
        stopping = true;
        out(c.dim("Stopping: no new work, finishing the runs in progress... (Ctrl+C again to stop now)"));
        void worker.stop().then(resolve);
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal); // what Cloud Run sends before it stops an instance
    });
    out("Worker stopped.");
  });
  return 0;
}

function printSweep(out: Out, r: SweepResult, opts: { quiet?: boolean } = {}) {
  const busy = r.expiredApprovals || r.gaveUp.length || r.scheduled.length;
  if (!busy) {
    if (!opts.quiet) out(c.dim("Sweep: nothing to do."));
    return;
  }
  if (r.expiredApprovals) out(c.yellow(`expired ${r.expiredApprovals} approval${r.expiredApprovals === 1 ? "" : "s"}`));
  for (const id of r.gaveUp) out(c.red(`gave up on ${id}: out of attempts`));
  if (!opts.quiet && r.scheduled.length) out(`advancing ${r.scheduled.join(", ")}`);
}

const onAdvanced = (out: Out) => (runId: string, run: Run | null) => {
  if (!run) return out(c.dim(`  ${runId}: another runner has it`));
  const extra = run.status === "awaiting_approval" ? c.dim(" · npm run runs") : run.error ? c.red(` · ${run.error}`) : "";
  out(`  ${runId}: ${statusLabel(run.status)} at step ${run.step}${extra}`);
};

const onError = (out: Out) => (runId: string, err: unknown) =>
  out(c.red(`  ${runId}: attempt failed: ${err instanceof Error ? err.message : err}`) + c.dim(" (the sweep retries it)"));
