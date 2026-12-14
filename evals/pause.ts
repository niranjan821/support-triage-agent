// Drives an eval run through REAL pauses: at every pause, everything in memory is closed
// (database, MCP connection, model client) and opened again before the decision is recorded
// and the run advanced. Only what the database saved carries over, which is what a new
// process would see. So every eval case also checks that a real Gemini conversation
// (thought signatures, call ids and all) survives being saved and resumed.
import type { Db } from "../src/db/client.js";
import { startRun, type RunResult } from "../src/agent/agent.js";
import type { ModelClient } from "../src/agent/model.js";
import type { ToolExecutor } from "../src/agent/tools.js";
import { advanceRun, type ToolCallRecord } from "../src/runs/advance.js";
import { decide, expireApprovals, listApprovals, type Approval } from "../src/runs/approvals.js";
import { isFinal, listEvents } from "../src/runs/store.js";

/** How the eval's "person" answers a waiting call. */
export type PauseAnswer = "approve" | "expire" | { reject: string };
/** Per tool name; "*" for any other tool. Unlisted tools are approved. */
export type DecideRule = Record<string, PauseAnswer>;

export const answerFor = (rule: DecideRule | undefined, tool: string): PauseAnswer => rule?.[tool] ?? rule?.["*"] ?? "approve";

/** Everything a process would hold in memory: opened fresh for every stretch of the run. */
export interface Session {
  db: Db;
  model: ModelClient;
  tools: ToolExecutor;
  close(): Promise<void>;
}

export interface PausedRunResult extends RunResult {
  pauses: number;
  /** Every approval the run asked for, as finally decided. */
  approvals: Approval[];
  /** Event types in order, for the "resumed across a real pause" check. */
  events: string[];
}

/**
 * Answer every waiting approval of a run by the rule. Decisions go through decide(), like the
 * CLI and the panel. "expire" moves the deadline into the past and lets expireApprovals() do
 * the rest, as the sweep would. Returns true if the run resumed.
 */
export async function answerPause(db: Db, runId: string, rule?: DecideRule): Promise<boolean> {
  const pending = await listApprovals(db, { runId, status: "pending" });
  let resumed = false;
  const expiring: string[] = [];
  for (const a of pending) {
    const answer = answerFor(rule, a.tool);
    if (answer === "expire") {
      expiring.push(a.id);
      continue;
    }
    const decision = answer === "approve" ? "approved" : "rejected";
    const res = await decide(db, a.id, decision, { by: "eval", reason: typeof answer === "object" ? answer.reject : undefined });
    if (!res.ok) throw new Error(`eval couldn't decide ${a.id}: ${res.reason}`);
    resumed ||= res.runResumed;
  }
  if (expiring.length) {
    await db.query("update approvals set expires_at = now() - interval '1 second' where id = any($1)", [expiring]);
    resumed ||= (await expireApprovals(db, { runId })).resumedRunIds.includes(runId);
  }
  return resumed;
}

/** Start a run and drive it to the end, reopening the whole session at every pause. */
export async function runWithPauses(task: string, open: () => Promise<Session>, rule?: DecideRule, maxPauses = 10): Promise<PausedRunResult> {
  const started = Date.now();
  let s = await open();
  let pauses = 0;
  try {
    const { id: runId } = await startRun(s.db, task, { model: s.model, tools: s.tools });
    let run = await advanceRun(s.db, runId, { model: s.model, tools: s.tools });
    while (run && run.status === "awaiting_approval") {
      if (++pauses > maxPauses) throw new Error(`run ${runId} paused more than ${maxPauses} times`);
      await s.close(); // the "process" ends while the run waits...
      s = await open(); // ...and a new one decides and continues it
      if (!(await answerPause(s.db, runId, rule))) throw new Error(`run ${runId} didn't resume after every approval was answered`);
      run = await advanceRun(s.db, runId, { model: s.model, tools: s.tools });
    }
    if (!run || !isFinal(run)) throw new Error(`run ${runId} stopped unfinished (${run?.status ?? "not claimed"})`);
    return {
      runId,
      status: run.status,
      answer: run.answer ?? "",
      toolCalls: run.toolCalls as ToolCallRecord[],
      steps: run.step,
      totalTokens: run.totalTokens,
      ms: Date.now() - started,
      pauses,
      approvals: await listApprovals(s.db, { runId }),
      events: (await listEvents(s.db, runId)).map((e) => e.type),
    };
  } finally {
    await s.close();
  }
}
