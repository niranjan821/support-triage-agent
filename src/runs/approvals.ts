// Approvals: a human's yes or no on a tool call, saved in the database so a run can
// pause (and its process go away) while it waits.
//
// - A paused turn's approvals are inserted in the same transaction that pauses the run,
//   all with the same expires_at (one approval set per model turn).
// - decide() records one decision. When the last approval in the set is decided, the
//   run goes back to 'running' and the caller schedules it to be advanced.
//
// Design: docs/design/pausable-runs.md, "Deciding" and "Expiry".
import type { Db, Queryable } from "../db/client.js";
import { assertTransition } from "./state.js";
import { appendEvents, newId } from "./store.js";
import type { RunEvent, RunStatus } from "./types.js";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type Decision = "approved" | "rejected";

export interface Approval {
  id: string;
  runId: string;
  step: number;
  callIndex: number;
  callId: string | null;
  tool: string;
  /** Frozen: exactly what runs if approved. */
  args: Record<string, unknown>;
  warnings: string[];
  status: ApprovalStatus;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface NewApproval {
  step: number;
  callIndex: number;
  callId?: string;
  tool: string;
  args: Record<string, unknown>;
  warnings: string[];
}

interface ApprovalRow {
  id: string;
  run_id: string;
  step: number;
  call_index: number;
  call_id: string | null;
  tool: string;
  args: Record<string, unknown>;
  warnings: string[];
  status: ApprovalStatus;
  reason: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  expires_at: Date;
  created_at: Date;
}

const toApproval = (r: ApprovalRow): Approval => ({
  id: r.id,
  runId: r.run_id,
  step: r.step,
  callIndex: r.call_index,
  callId: r.call_id,
  tool: r.tool,
  args: r.args,
  warnings: r.warnings,
  status: r.status,
  reason: r.reason,
  decidedBy: r.decided_by,
  decidedAt: r.decided_at,
  expiresAt: r.expires_at,
  createdAt: r.created_at,
});

export const DEFAULT_APPROVAL_EXPIRY_SECONDS = 86400;

/**
 * Insert a paused turn's approvals. Call inside the transaction that pauses the run.
 * now() is fixed for a whole transaction in Postgres, so the whole set gets one expires_at.
 * The expiry is read from settings when the approvals are created: changing the setting
 * later doesn't move approvals that already exist.
 */
export async function insertApprovals(tx: Queryable, runId: string, approvals: NewApproval[]): Promise<Approval[]> {
  const out: Approval[] = [];
  for (const a of approvals) {
    const [row] = await tx.query<ApprovalRow>(
      `insert into approvals (id, run_id, step, call_index, call_id, tool, args, warnings, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, now() + make_interval(secs => coalesce(
         (select (value #>> '{}')::int from settings where key = 'approval_expiry_seconds'), $9)))
       returning *`,
      [newId("apr"), runId, a.step, a.callIndex, a.callId ?? null, a.tool, JSON.stringify(a.args), JSON.stringify(a.warnings), DEFAULT_APPROVAL_EXPIRY_SECONDS],
    );
    out.push(toApproval(row));
  }
  return out;
}

export async function getApproval(db: Queryable, id: string): Promise<Approval | null> {
  const [row] = await db.query<ApprovalRow>("select * from approvals where id = $1", [id]);
  return row ? toApproval(row) : null;
}

/** Approvals, oldest first. Filter by run, by step (one turn's set) and/or by status. */
export async function listApprovals(db: Queryable, opts: { runId?: string; step?: number; status?: ApprovalStatus } = {}): Promise<Approval[]> {
  const rows = await db.query<ApprovalRow>(
    `select * from approvals
     where ($1::text is null or run_id = $1)
       and ($2::int is null or step = $2)
       and ($3::text is null or status = $3)
     order by created_at, call_index`,
    [opts.runId ?? null, opts.step ?? null, opts.status ?? null],
  );
  return rows.map(toApproval);
}

export type DecideResult =
  | { ok: true; approval: Approval; /** true when this was the set's last decision: advance the run now */ runResumed: boolean }
  | { ok: false; reason: "not_found" | "already_decided" | "expired"; approval?: Approval };

/**
 * Record a human's decision on one approval.
 *
 * Runs in one transaction that first locks the run's row. Without that lock, two people
 * deciding the last two approvals at the same moment could each still see the other's
 * approval as pending (neither has committed yet), and neither would resume the run.
 *
 * The update only applies to an approval that is still pending and not expired, so if
 * two approvers click on the same one, exactly one wins.
 *
 * If this was the set's last decision, the run goes back to 'running' and runResumed is
 * true: the caller then schedules the run to be advanced (after this commit, so the
 * runner sees the decision).
 */
export async function decide(db: Db, approvalId: string, decision: Decision, opts: { by: string; reason?: string }): Promise<DecideResult> {
  return db.transaction(async (tx) => {
    const [target] = await tx.query<{ run_id: string }>("select run_id from approvals where id = $1", [approvalId]);
    if (!target) return { ok: false, reason: "not_found" } as const;
    const status = await lockRun(tx, target.run_id);

    const [row] = await tx.query<ApprovalRow>(
      `update approvals
       set status = $2, reason = $3, decided_by = $4, decided_at = now()
       where id = $1 and status = 'pending' and expires_at > now()
       returning *`,
      [approvalId, decision, opts.reason?.trim() || null, opts.by],
    );
    if (!row) {
      const current = (await getApproval(tx, approvalId))!;
      const reason = current.status === "pending" || current.status === "expired" ? "expired" : "already_decided";
      return { ok: false, reason, approval: current } as const;
    }
    const approval = toApproval(row);
    const events: RunEvent[] = [
      { type: "approval_decided", data: { step: approval.step, approvalId, tool: approval.tool, decision, by: opts.by, reason: approval.reason } },
    ];
    const runResumed = await resumeIfSettled(tx, approval.runId, approval.step, status, events);
    await appendEvents(tx, approval.runId, events);
    return { ok: true, approval, runResumed } as const;
  });
}

/**
 * Mark overdue pending approvals as expired, and resume each run whose turn is now settled.
 * Called by the sweep, and by the approvals panel and CLI before they list approvals, so an
 * expired approval shows as expired the moment anyone looks. Returns the runs to advance.
 * One transaction per run, holding the same row lock as decide(): an expiry and a
 * last-second decision on the same run take turns instead of both missing the resume.
 */
export async function expireApprovals(db: Db, opts: { runId?: string } = {}): Promise<{ expired: number; resumedRunIds: string[] }> {
  const due = await db.query<{ run_id: string; step: number }>(
    `select distinct run_id, step from approvals
     where status = 'pending' and expires_at <= now() and ($1::text is null or run_id = $1)`,
    [opts.runId ?? null],
  );
  let expired = 0;
  const resumedRunIds: string[] = [];
  for (const { run_id: runId, step } of due) {
    await db.transaction(async (tx) => {
      const status = await lockRun(tx, runId);
      const rows = await tx.query<ApprovalRow>(
        `update approvals set status = 'expired', decided_at = now()
         where run_id = $1 and step = $2 and status = 'pending' and expires_at <= now()
         returning *`,
        [runId, step],
      );
      if (!rows.length) return; // decided while we weren't holding the lock
      expired += rows.length;
      const events: RunEvent[] = rows.map((r) => ({ type: "approval_expired", data: { step, approvalId: r.id, tool: r.tool } }));
      if (await resumeIfSettled(tx, runId, step, status, events)) resumedRunIds.push(runId);
      await appendEvents(tx, runId, events);
    });
  }
  return { expired, resumedRunIds };
}

/** Lock the run's row until the transaction ends, so decisions and expiries on one run take turns. */
async function lockRun(tx: Queryable, runId: string): Promise<RunStatus> {
  const [run] = await tx.query<{ status: RunStatus }>("select status from runs where id = $1 for update", [runId]);
  return run.status;
}

/**
 * If no approval in the turn's set is still pending, put the paused run back to 'running'.
 * The one place this happens, for decisions and expiries alike. Call with the run locked.
 */
async function resumeIfSettled(tx: Queryable, runId: string, step: number, status: RunStatus, events: RunEvent[]): Promise<boolean> {
  const [{ left }] = await tx.query<{ left: number }>(
    "select count(*)::int as left from approvals where run_id = $1 and step = $2 and status = 'pending'",
    [runId, step],
  );
  if (left > 0 || status !== "awaiting_approval") return false;
  assertTransition(status, "running");
  // Bump the version: anything that loaded the paused run is now stale.
  await tx.query("update runs set status = 'running', version = version + 1, updated_at = now() where id = $1", [runId]);
  events.push({ type: "run_resumed", data: { step } });
  return true;
}
