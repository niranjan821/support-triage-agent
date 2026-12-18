// The approvals of one turn. The run resumes only when all of them are decided, and the
// turn's low-risk writes wait with them (held writes): both are said here, not left to guess.
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { api, keys, type Approval, type RunDetail } from "../../lib/api";
import { useRunDrawer } from "../../lib/run-drawer";
import { ApprovalCard, type Notice } from "./ApprovalCard";

const caseOf = (run: RunDetail | undefined, approvals: Approval[]) =>
  run?.task.match(/CASE-\d+/)?.[0] ?? (approvals.find((a) => typeof a.args.case_id === "string")?.args.case_id as string | undefined);

/** Tools held in this turn until its approvals are decided (from the writes_held event). */
export const heldTools = (run: RunDetail | undefined, step: number) =>
  (run?.events ?? [])
    .filter((e) => e.type === "writes_held" && e.data.step === step)
    .flatMap((e) => (e.data.tools as string[]) ?? []);

/** The element id of a turn's group, so the chat's "Review" can scroll to it. */
export const turnId = (runId: string, step: number) => `turn-${runId}-${step}`;

export function ApprovalGroup(props: { runId: string; step: number; approvals: Approval[]; now: number; onNotice(n: Notice): void }) {
  const { runId, step, approvals } = props;
  const { data: run } = useQuery({ queryKey: keys.run(runId), queryFn: () => api.run(runId) });
  const caseId = caseOf(run, approvals);
  const held = heldTools(run, step);
  const n = approvals.length;
  const { open } = useRunDrawer();

  return (
    <section
      id={turnId(runId, step)}
      aria-label={`${caseId ?? runId}, step ${step}`}
      className="scroll-mt-4 rounded-xl border border-human-line bg-[#141210]"
    >
      <header className="flex flex-col gap-0.5 border-b border-[#2E2717] px-3.5 py-2.5">
        <div className="flex flex-wrap items-baseline gap-2">
          <b className="font-semibold">{caseId ?? (run ? run.task : "Run")}</b>
          <button
            type="button"
            onClick={() => open(runId)}
            aria-label={`Open run ${runId}`}
            className="inline-flex items-center gap-0.5 rounded font-mono text-[12px] text-muted hover:text-ink"
          >
            {runId} · step {step}
            <ChevronRight aria-hidden className="size-3.5" />
          </button>
        </div>
        {n > 1 && (
          <p className="text-[12px] text-human-text">
            {n} decisions in this turn. The run resumes when {n === 2 ? "both are" : "all are"} decided.
          </p>
        )}
        {held.length > 0 && (
          <p className="text-[12px] text-muted">
            Held until then: <span className="font-mono">{held.join(", ")}</span>
          </p>
        )}
      </header>
      <div className="divide-y divide-[#2E2717]">
        {approvals.map((approval) => (
          <ApprovalCard key={approval.id} approval={approval} now={props.now} onNotice={props.onNotice} />
        ))}
      </div>
    </section>
  );
}
