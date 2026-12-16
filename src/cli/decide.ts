// npm run approve -- apr_x [--by alice]
// npm run reject  -- apr_x --reason "wrong team" [--by alice]
//
// Records the decision with decide(), the same path the approval panel will use. If it was
// the last open decision of the run's turn, the run resumes and this command advances it
// right here, printing what it does. If a worker is running too, the two race to claim the
// run and the lease lets exactly one of them have it.
import { advanceRun } from "../runs/advance.js";
import { decide, expireApprovals, getApproval, listApprovals, type Decision } from "../runs/approvals.js";
import type { Run } from "../runs/types.js";
import { withConnection, type CliContext, type ExitCode, type Out } from "./context.js";
import { c, statusLabel } from "./format.js";
import { printApproval } from "./runs.js";

export async function decideCommand(
  ctx: CliContext,
  approvalId: string,
  decision: Decision,
  opts: { reason?: string; by?: string } = {},
): Promise<ExitCode> {
  const { db, out } = ctx;
  const found = await getApproval(db, approvalId);
  if (!found) {
    out(c.red(`No approval ${approvalId}. List the waiting ones with: npm run runs`));
    return 1;
  }
  // An overdue approval is expired here first (and its run resumed), the same as the sweep would.
  const { resumedRunIds } = await expireApprovals(db, { runId: found.runId });

  const by = opts.by ?? ctx.user;
  const result = await decide(db, approvalId, decision, { by, reason: opts.reason });
  if (!result.ok) {
    const now = result.approval;
    out(
      result.reason === "expired"
        ? c.red(`Too late: ${approvalId} expired at ${now?.expiresAt.toISOString()}. The run continued without it.`)
        : c.red(`${approvalId} was already ${now?.status}${now?.decidedBy ? ` by ${now.decidedBy}` : ""}.`),
    );
    if (resumedRunIds.length) await advance(ctx, found.runId);
    return 1;
  }

  out(`${statusLabel(decision)} ${approvalId} (${result.approval.tool}) as ${by}${result.approval.reason ? `: "${result.approval.reason}"` : ""}`);
  if (!result.runResumed) {
    const left = await listApprovals(db, { runId: found.runId, step: found.step, status: "pending" });
    out(c.dim(`The run continues once the other ${left.length === 1 ? "approval is" : `${left.length} approvals are`} decided:`));
    for (const a of left) printApproval(out, a);
    return 0;
  }
  await advance(ctx, found.runId);
  return 0;
}

/** Advance a resumed run in this process until it pauses again or finishes. */
async function advance(ctx: CliContext, runId: string) {
  const { out } = ctx;
  out(c.dim(`Run ${runId} resumed. Advancing it here...`));
  const run = await withConnection(ctx, (deps) =>
    advanceRun(ctx.db, runId, {
      ...deps,
      onEvent: (e) => {
        deps.onEvent?.(e);
        if (e.kind === "tool") out(c.cyan(`→ ${e.text}`));
      },
    }),
  );
  await report(ctx.db, out, runId, run);
}

/** What happened to a run after this process tried to advance it. Shared with triage. */
export async function report(db: CliContext["db"], out: Out, runId: string, run: Run | null) {
  if (!run) {
    out(c.dim(`Another runner (a worker?) claimed ${runId} first. Follow it with: npm run show -- ${runId}`));
    return;
  }
  if (run.status === "awaiting_approval") {
    out(`\n${statusLabel(run.status)}: the run is saved and waiting for a person. Nothing is held in memory: decide any time.`);
    for (const a of await listApprovals(db, { runId, status: "pending" })) printApproval(out, a);
    out(c.dim(`npm run approve -- <id>   |   npm run reject -- <id> --reason "..."`));
    return;
  }
  if (run.answer) out("\n" + c.bold(run.answer.trim()));
  if (run.error) out("\n" + c.red(run.error));
  out(c.dim(`\nrun ${run.id} · ${run.status} · ${run.step} steps · ${run.totalTokens} tokens · npm run show -- ${run.id}`));
}
