// npm run runs                 recent runs, and every approval still waiting for a person
// npm run show -- run_x        one run: status, approvals and its timeline from run_events
import { expireApprovals, listApprovals, type Approval } from "../runs/approvals.js";
import { getRun, listEvents, listRuns } from "../runs/store.js";
import type { CliContext, ExitCode, Out } from "./context.js";
import { ago, argLines, c, clip, expiresIn, formatDuration, pad, statusLabel } from "./format.js";

export async function runsCommand(ctx: CliContext, opts: { limit?: number } = {}): Promise<ExitCode> {
  const { db, out } = ctx;
  // Expire first, so an approval past its deadline never shows as still waiting.
  await expireApprovals(db);
  const runs = await listRuns(db, { limit: opts.limit ?? 15 });
  if (!runs.length) {
    out("No runs yet. Start one with: npm run triage -- CASE-1004");
    return 0;
  }
  out(c.bold("Runs") + c.dim(" (newest first)"));
  for (const r of runs) {
    out(`  ${r.id}  ${pad(statusLabel(r.status), 18)} ${pad(`step ${r.step}`, 8)} ${pad(ago(r.createdAt), 10)}  ${clip(r.task, 50)}`);
  }

  const pending = await listApprovals(db, { status: "pending" });
  out("");
  if (!pending.length) {
    out(c.dim("No approvals waiting."));
    return 0;
  }
  out(c.bold("Waiting for approval"));
  for (const a of pending) printApproval(out, a);
  out(c.dim("\nnpm run approve -- <id>   |   npm run reject -- <id> --reason \"...\""));
  return 0;
}

export function printApproval(out: Out, a: Approval) {
  out(`  ${c.bold(a.id)}  ${c.yellow(a.tool)}  run ${a.runId} step ${a.step}  ${c.dim(expiresIn(a))}`);
  for (const line of argLines(a.args, "      ")) out(line);
  for (const w of a.warnings) out(`      ${c.red("! " + w)}`);
}

export async function showCommand(ctx: CliContext, runId: string): Promise<ExitCode> {
  const { db, out } = ctx;
  await expireApprovals(db, { runId });
  const run = await getRun(db, runId);
  if (!run) {
    out(c.red(`No run ${runId}. List them with: npm run runs`));
    return 1;
  }
  out(`${c.bold(run.id)}  ${statusLabel(run.status)}  ${c.dim(`${run.mode} · step ${run.step} · ${run.totalTokens} tokens · prompt ${run.promptVersion}`)}`);
  out(`  ${run.task}`);
  if (run.leaseOwner) out(c.dim(`  held by ${run.leaseOwner} until ${run.leaseUntil?.toISOString()}`));
  if (run.lastError && run.status !== "failed") out(c.red(`  last error: ${run.lastError}`));

  const approvals = await listApprovals(db, { runId });
  if (approvals.length) {
    out("\n" + c.bold("Approvals"));
    for (const a of approvals) {
      const who = a.decidedBy ? ` by ${a.decidedBy}` : "";
      const why = a.reason ? `: "${a.reason}"` : "";
      const when = a.status === "pending" ? c.dim(expiresIn(a)) : "";
      out(`  ${a.id}  step ${a.step}  ${pad(a.tool, 14)} ${statusLabel(a.status)}${who}${why} ${when}`);
    }
  }

  const events = await listEvents(db, runId);
  if (events.length) {
    out("\n" + c.bold("Timeline"));
    const t0 = new Date(events[0].ts).getTime();
    for (const e of events) {
      const at = `+${formatDuration((new Date(e.ts).getTime() - t0) / 1000)}`;
      out(`  ${c.dim(pad(at, 9))} ${pad(eventName(e.type), 20)} ${describeEvent(e.type, e.data)}`);
    }
  }

  if (run.answer) out("\n" + c.bold("Answer") + "\n" + run.answer.trim());
  if (run.error) out("\n" + c.red(run.error));
  return 0;
}

/** Pause, resume and decision events stand out: they are the point of the demo. */
function eventName(type: string) {
  if (type === "run_claimed") return c.cyan(type);
  if (["run_paused", "run_resumed","approval_decided", "approval_expired", "approval_requested", "writes_held"].includes(type)) return c.yellow(type);
  if (type === "guardrail") return c.red(type);
  return type;
}

function describeEvent(type: string, d: Record<string, unknown>): string {
  switch (type) {
    case "run_start":
      return c.dim(`${d.mode} · ${d.model}`);
    case "model_call":
      return c.dim(`step ${d.step} · ${d.model} · ${Number(d.inputTokens) + Number(d.outputTokens)} tokens · ${d.ms}ms`);
    case "tool_call":
      return `${d.tool} ${c.dim(String(d.approval))}${d.ok === false ? c.red(" error") : ""}`;
    case "approval_requested":
      return `${d.tool} ${c.dim(String(d.approvalId))}`;
    case "run_paused":
      return c.dim(`waiting for ${d.waitingFor}`);
    case "writes_held":
      return `${(d.tools as string[]).join(", ")} ${c.dim("held until the decision")}`;
    case "approval_decided":
      return `${d.tool} ${d.decision} by ${d.by}${d.reason ? `: "${d.reason}"` : ""}`;
    case "approval_expired":
      return `${d.tool} ${c.dim(String(d.approvalId))}`;
    case "run_claimed":
      return c.dim(`by ${d.owner} · attempt ${d.attempt}`);
    case "run_resumed":
      return c.dim(`after step ${d.step}`);
    case "guardrail":
      return `${d.rule}: ${clip(String(d.detail), 80)}`;
    case "run_end":
      return `${d.status} ${c.dim(`· ${d.steps} steps · ${d.totalTokens} tokens`)}`;
    default:
      return c.dim(clip(JSON.stringify(d), 80));
  }
}
