// npm run triage -- CASE-1004 [--readonly] [--detach]
// npm run chat
//
// In a terminal, a pause asks you right away. With --detach, or when input isn't a
// terminal (piped, CI), the run is left waiting instead and this process exits: decide
// later with npm run approve / reject. Leaving it waiting is safer than guessing an
// answer from input that was never meant for the question.
import readline from "node:readline/promises";
import { runAgent, type Approver } from "../agent/agent.js";
import { MODEL_CHAIN } from "../llm.js";
import { getRun } from "../runs/store.js";
import { withConnection, type CliContext, type ExitCode } from "./context.js";
import { report } from "./decide.js";
import { argLines, c, expiresIn } from "./format.js";

export interface TriageOptions {
  readonly?: boolean;
  /** Ask about approvals in this terminal. false: leave the run waiting and return. */
  interactive: boolean;
  rl?: readline.Interface;
}

/** Asks in the terminal. No answer (input closed, Ctrl+D) means no: a write never happens without a human "yes". */
export function terminalApprover(rl: readline.Interface, out: CliContext["out"]): Approver {
  return async ({ approvalId, tool, args, warnings, expiresAt }) => {
    out(`\n${c.yellow(c.bold("APPROVAL NEEDED"))} ${c.bold(tool)} ${c.dim(`${approvalId} · ${expiresIn({ expiresAt })}`)}`);
    for (const line of argLines(args)) out(line);
    for (const w of warnings) out(`  ${c.red("! " + w)}`);
    const answer = (await rl.question(`  Approve? ${c.dim("[y/N]")} `).catch(() => "")).trim().toLowerCase();
    const yes = answer === "y" || answer === "yes";
    if (yes) {
      out(`  ${c.green("approved")}`);
      return true;
    }
    const reason = (await rl.question(`  Reason for the agent ${c.dim("(optional)")}: `).catch(() => "")).trim();
    out(`  ${c.red("rejected")}`);
    return { approve: false, reason: reason || undefined };
  };
}

export async function askCommand(ctx: CliContext, task: string, opts: TriageOptions): Promise<ExitCode> {
  const { db, out } = ctx;
  const mode = opts.readonly ? "readonly" : "full";
  return withConnection(ctx, async (deps) => {
    out(c.dim(`models ${MODEL_CHAIN.join(" → ")} · ${deps.tools.tools.length} tools · mode ${mode} · ${db.engine}${opts.interactive ? "" : " · detached"}\n`));
    const result = await runAgent(task, {
      db,
      model: deps.model,
      tools: deps.tools,
      mode,
      approve: opts.interactive && opts.rl ? terminalApprover(opts.rl, out) : undefined,
      onEvent: (e) => {
        if (e.kind === "tool") out(c.cyan(`→ ${e.text}`));
        if (e.kind === "thinking") out(c.dim(e.text.trim()));
      },
    });
    await report(db, out, result.runId, await getRun(db, result.runId));
    return 0;
  });
}
