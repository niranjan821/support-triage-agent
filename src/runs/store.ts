// Reads and writes runs, and enforces the lease rules.
//
// - claimLease: one atomic UPDATE takes the lease only if it's free or expired.
// - Every save is fenced: it applies only if this runner still holds the lease
//   AND the run's version hasn't moved since it was loaded. Otherwise it throws
//   LeaseLostError and the runner must drop its work.
// - Times come from the database (now()), never from the runner's clock.
//
// Design: docs/design/pausable-runs.md, "Leases and fencing" and "Who picks up a run".
import os from "node:os";
import { createHash, randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db/client.js";
import { redactPii } from "../policy.js";
import { assertTransition, FINAL_STATUSES } from "./state.js";
import type { NewRun, Run, RunChanges, RunEvent, RunStatus } from "./types.js";

export const LEASE_SECONDS = Number(process.env.LEASE_SECONDS ?? 60);

/** Claims allowed since the last pause. After that the sweep ends the run as failed. */
export const MAX_ATTEMPTS = Number(process.env.MAX_RUN_ATTEMPTS ?? 3);

/** Names this process. On Cloud Run the hostname says which instance it was. */
export const WORKER_ID = `${os.hostname()}-${process.pid}`;

/**
 * A fresh lease owner for every claim: "<worker>:<random>". Unique per claim, not per
 * process, so if one process ends up advancing the same run twice (a stale attempt and
 * a new one), the two attempts still count as different owners.
 */
export const newLeaseOwner = () => `${WORKER_ID}:${randomBytes(3).toString("hex")}`;

export class LeaseLostError extends Error {
  constructor(readonly runId: string, readonly owner: string | null) {
    super(`Run ${runId}: lease lost by ${owner ?? "(no owner)"}. Another runner has taken over or the run changed.`);
    this.name = "LeaseLostError";
  }
}

/** Short, typeable ids (for `npm run approve -- run_...`). 60 random bits: collisions are negligible. */
export const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("base64url").slice(0, 10)}`;

interface RunRow {
  id: string;
  task: string;
  mode: Run["mode"];
  status: RunStatus;
  step: number;
  contents: unknown[];
  pending_turn: unknown | null;
  tool_calls: unknown[];
  total_tokens: number;
  suspected_injection: boolean;
  system_prompt: string;
  prompt_version: string;
  tools_offered: string[];
  answer: string | null;
  error: string | null;
  lease_owner: string | null;
  lease_until: Date | null;
  version: number;
  attempts: number;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

const toRun = (r: RunRow): Run => ({
  id: r.id,
  task: r.task,
  mode: r.mode,
  status: r.status,
  step: r.step,
  contents: r.contents,
  pendingTurn: r.pending_turn,
  toolCalls: r.tool_calls,
  totalTokens: r.total_tokens,
  suspectedInjection: r.suspected_injection,
  systemPrompt: r.system_prompt,
  promptVersion: r.prompt_version,
  toolsOffered: r.tools_offered,
  answer: r.answer,
  error: r.error,
  leaseOwner: r.lease_owner,
  leaseUntil: r.lease_until,
  version: r.version,
  attempts: r.attempts,
  lastError: r.last_error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

// The only columns a save may set, and whether they hold JSON. A fixed list, so
// building the SET clause from it can't inject SQL.
const CHANGE_COLUMNS: Record<keyof RunChanges, { column: string; json: boolean }> = {
  step: { column: "step", json: false },
  contents: { column: "contents", json: true },
  pendingTurn: { column: "pending_turn", json: true },
  toolCalls: { column: "tool_calls", json: true },
  totalTokens: { column: "total_tokens", json: false },
  suspectedInjection: { column: "suspected_injection", json: false },
  answer: { column: "answer", json: false },
  error: { column: "error", json: false },
};

export const promptVersion = (systemPrompt: string) => createHash("sha256").update(systemPrompt).digest("hex").slice(0, 12);

export async function createRun(db: Queryable, input: NewRun, events: RunEvent[] = []): Promise<Run> {
  const [row] = await db.query<RunRow>(
    `insert into runs (id, task, mode, status, contents, system_prompt, prompt_version, tools_offered)
     values ($1, $2, $3, 'queued', $4::jsonb, $5, $6, $7)
     returning *`,
    [newId("run"), input.task, input.mode, JSON.stringify(input.contents), input.systemPrompt, promptVersion(input.systemPrompt), input.toolsOffered],
  );
  await appendEvents(db, row.id, events);
  return toRun(row);
}

export async function getRun(db: Queryable, id: string): Promise<Run | null> {
  const [row] = await db.query<RunRow>("select * from runs where id = $1", [id]);
  return row ? toRun(row) : null;
}

export async function listRuns(db: Queryable, opts: { status?: RunStatus; limit?: number } = {}): Promise<Run[]> {
  const rows = await db.query<RunRow>(
    `select * from runs where ($1::text is null or status = $1) order by created_at desc limit $2`,
    [opts.status ?? null, opts.limit ?? 50],
  );
  return rows.map(toRun);
}

/**
 * Take the lease on a run, if nobody holds it or the holder's lease ran out.
 * Checking and taking happen in ONE statement, so two runners racing can't both win.
 * Each claim counts as an attempt; a run that has used up its attempts can't be claimed
 * (the sweep ends it as failed).
 * Returns the run (status now 'running', version bumped), or null if someone else has it,
 * the run isn't in a state to be advanced, or it's out of attempts.
 */
export async function claimLease(
  db: Db,
  runId: string,
  owner = newLeaseOwner(),
  seconds = LEASE_SECONDS,
  maxAttempts = MAX_ATTEMPTS,
): Promise<Run | null> {
  // The run_claimed event is written by the same statement (a data-modifying CTE), so it
  // exists exactly when the claim does: the timeline shows every runner that picked the run up.
  const [row] = await db.query<RunRow>(
    `with claimed as (
       update runs
       set lease_owner = $2,
           lease_until = now() + make_interval(secs => $3),
           status = 'running',
           attempts = attempts + 1,
           version = version + 1,
           updated_at = now()
       where id = $1
         and status in ('queued', 'running')
         and (lease_until is null or lease_until < now())
         and attempts < $4
       returning *
     ), event as (
       insert into run_events (run_id, type, data)
       select id, 'run_claimed', jsonb_build_object('step', step, 'owner', lease_owner, 'attempt', attempts) from claimed
     )
     select * from claimed`,
    [runId, owner, seconds, maxAttempts],
  );
  return row ? toRun(row) : null;
}

/** Save progress after a step and renew the lease. Fenced: throws LeaseLostError if this runner lost the run. */
export function saveCheckpoint(db: Db, run: Run, changes: RunChanges, events: RunEvent[] = [], leaseSeconds = LEASE_SECONDS): Promise<Run> {
  return fencedSave(db, run, { changes, events, release: false, leaseSeconds });
}

/**
 * Heartbeat: push the lease out while a long step runs (a slow model call with retries).
 * Checks the owner only and does NOT bump the version: a heartbeat isn't a save, and
 * bumping the version would make the runner's own next save fail its fence. The owner
 * is unique per claim, so if anyone else claimed the run, this returns false.
 */
export async function renewLease(db: Queryable, run: Run, seconds = LEASE_SECONDS): Promise<boolean> {
  const rows = await db.query(
    `update runs set lease_until = now() + make_interval(secs => $3)
     where id = $1 and lease_owner = $2
     returning id`,
    [run.id, run.leaseOwner, seconds],
  );
  return rows.length === 1;
}

/**
 * Pause for approval or finish the run, and release the lease so any runner can pick it up next. Fenced.
 * `alsoInTransaction` runs in the same transaction, after the fence passed: the pause uses it to
 * insert its approvals, so a run is never paused without them (or approvals left for a run that isn't).
 */
export function pauseOrFinish(
  db: Db,
  run: Run,
  status: "awaiting_approval" | "done" | "failed" | "step_limit" | "token_limit",
  changes: RunChanges = {},
  events: RunEvent[] = [],
  alsoInTransaction?: (tx: Queryable) => Promise<unknown>,
): Promise<Run> {
  return fencedSave(db, run, { changes, events, status, release: true, alsoInTransaction });
}

async function fencedSave(
  db: Db,
  run: Run,
  opts: {
    changes: RunChanges;
    events: RunEvent[];
    status?: RunStatus;
    release: boolean;
    leaseSeconds?: number;
    alsoInTransaction?: (tx: Queryable) => Promise<unknown>;
  },
): Promise<Run> {
  if (!run.leaseOwner) throw new LeaseLostError(run.id, null); // never claimed: nothing to save with
  if (opts.status) assertTransition(run.status, opts.status);

  const params: unknown[] = [run.id, run.leaseOwner, run.version];
  const sets: string[] = [];
  for (const [key, value] of Object.entries(opts.changes)) {
    if (value === undefined) continue;
    const col = CHANGE_COLUMNS[key as keyof RunChanges];
    if (!col) throw new Error(`Unknown run field: ${key}`);
    params.push(col.json && value !== null ? JSON.stringify(value) : value);
    sets.push(`${col.column} = $${params.length}${col.json ? "::jsonb" : ""}`);
  }
  if (opts.status) {
    params.push(opts.status);
    sets.push(`status = $${params.length}`);
  }
  // Pausing is a normal end of an attempt: the next resume starts a fresh count.
  if (opts.status === "awaiting_approval") sets.push("attempts = 0");
  if (opts.release) {
    sets.push("lease_owner = null", "lease_until = null");
  } else {
    params.push(opts.leaseSeconds ?? LEASE_SECONDS);
    sets.push(`lease_until = now() + make_interval(secs => $${params.length})`);
  }
  sets.push("version = version + 1", "updated_at = now()");

  // The checkpoint and its events commit together: if the save is turned away,
  // the events are thrown away too, so the log never shows a step that didn't happen.
  return db.transaction(async (tx) => {
    // Fence: same owner AND same version as when this runner loaded the run.
    // (An expired lease that nobody else has claimed still passes: owner and
    // version are unchanged, so no one else has touched the run.)
    const [row] = await tx.query<RunRow>(
      `update runs set ${sets.join(", ")}
       where id = $1 and lease_owner = $2 and version = $3
       returning *`,
      params,
    );
    if (!row) throw new LeaseLostError(run.id, run.leaseOwner);
    await opts.alsoInTransaction?.(tx);
    await appendEvents(tx, run.id, opts.events);
    return toRun(row);
  });
}

/**
 * An attempt failed with an error (e.g. the model API down after all retries). Save why,
 * and release the lease so the sweep can retry it at once instead of waiting for it to run out.
 * Fenced like a save; if the fence fails, someone else owns the run and there's nothing to do.
 */
export async function recordFailure(db: Queryable, run: Run, message: string): Promise<boolean> {
  const rows = await db.query(
    `update runs set last_error = $4, lease_owner = null, lease_until = null, version = version + 1, updated_at = now()
     where id = $1 and lease_owner = $2 and version = $3
     returning id`,
    [run.id, run.leaseOwner, run.version, message.slice(0, 2000)],
  );
  return rows.length === 1;
}

/**
 * Runs that should be advancing but nobody is: queued or running, with no lease or an
 * expired one (the runner crashed, the run was never started, or it was resumed and the
 * trigger was lost). Only those with attempts left; the others are for giveUpOnRuns.
 */
export async function findStuckRuns(db: Queryable, maxAttempts = MAX_ATTEMPTS, limit = 100): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `select id from runs
     where status in ('queued', 'running')
       and (lease_until is null or lease_until < now())
       and attempts < $1
     order by updated_at
     limit $2`,
    [maxAttempts, limit],
  );
  return rows.map((r) => r.id);
}

/**
 * End runs that used up their attempts and aren't being advanced right now, as failed,
 * with the last error. Only 'running' ones: a run is 'running' once claimed, and running → failed
 * is an allowed change. pending_turn is kept, to show where it got stuck.
 */
export async function giveUpOnRuns(db: Db, maxAttempts = MAX_ATTEMPTS): Promise<string[]> {
  return db.transaction(async (tx) => {
    const rows = await tx.query<{ id: string; attempts: number; step: number; total_tokens: number; error: string }>(
      `update runs
       set status = 'failed',
           error = 'Gave up after ' || attempts || ' attempts: ' || coalesce(last_error, 'the runner stopped without reporting an error'),
           lease_owner = null, lease_until = null, version = version + 1, updated_at = now()
       where status = 'running'
         and attempts >= $1
         and (lease_until is null or lease_until < now())
       returning id, attempts, step, total_tokens, error`,
      [maxAttempts],
    );
    for (const r of rows) {
      await appendEvents(tx, r.id, [
        { type: "guardrail", data: { step: r.step, rule: "retry_limit", detail: r.error } },
        { type: "run_end", data: { status: "failed", steps: r.step, totalTokens: r.total_tokens } },
      ]);
    }
    return rows.map((r) => r.id);
  });
}

/** Append to the run's event log, with emails and phone numbers masked. */
export async function appendEvents(tx: Queryable, runId: string, events: RunEvent[]) {
  for (const e of events) {
    await tx.query("insert into run_events (run_id, type, data) values ($1, $2, $3::jsonb)", [
      runId,
      e.type,
      redactPii(JSON.stringify(e.data)),
    ]);
  }
}

/** A saved event. `id` is the run_events row id: increasing, and what the live stream uses as its event id. */
export interface StoredEvent extends RunEvent {
  id: number;
  ts: Date;
}

export async function listEvents(db: Queryable, runId: string): Promise<StoredEvent[]> {
  // bigserial comes back as a string from pg; ids stay far below 2^53, so a number is safe.
  const rows = await db.query<{ id: string | number; type: string; data: Record<string, unknown>; ts: Date }>(
    "select id, type, data, ts from run_events where run_id = $1 order by id",
    [runId],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/** A saved event with the run it belongs to: what the live stream sends. */
export interface FeedEvent extends StoredEvent {
  runId: string;
}

/**
 * Events of every run with an id above `afterId`, oldest first, skipping the ids in `exclude`
 * (ones the caller has already sent). For the live stream and its reconnects.
 */
export async function eventsAfter(db: Queryable, afterId: number, opts: { exclude?: number[]; limit?: number } = {}): Promise<FeedEvent[]> {
  const rows = await db.query<{ id: string | number; run_id: string; type: string; data: Record<string, unknown>; ts: Date }>(
    `select id, run_id, type, data, ts from run_events
     where id > $1 and not (id = any($2::bigint[]))
     order by id limit $3`,
    [afterId, opts.exclude ?? [], opts.limit ?? 500],
  );
  return rows.map((r) => ({ id: Number(r.id), runId: r.run_id, type: r.type, data: r.data, ts: r.ts }));
}

/** The newest event id, or 0 if there are none: where a stream that starts "from now" begins. */
export async function lastEventId(db: Queryable): Promise<number> {
  const [row] = await db.query<{ id: string | number | null }>("select max(id) as id from run_events");
  return Number(row?.id ?? 0);
}

export const isFinal = (run: Run) => FINAL_STATUSES.has(run.status);
