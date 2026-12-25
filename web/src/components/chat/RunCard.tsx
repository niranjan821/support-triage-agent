// One run in the chat feed: the task as the person's message, then the agent's side, live:
// what it's saying, the tools it called, a pause that needs someone, and the answer.
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { api, keys, type RunDetail, type RunSummary } from "../../lib/api";
import { useRunDrawer } from "../../lib/run-drawer";
import { isFinal, latestText, runStats, STATUS, toolChips, TONE_TEXT } from "../../lib/runs";
import { cn } from "../../lib/utils";
import { heldTools, turnId } from "../approvals/ApprovalGroup";
import { Markdown } from "../ui/Markdown";

/** Scroll the approvals panel to this turn and put focus on its first button. */
function review(runId: string, step: number) {
  const el = document.getElementById(turnId(runId, step));
  el?.scrollIntoView({ behavior: "smooth", block: "start" });
  el?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
}

export function RunCard({ summary }: { summary: RunSummary }) {
  const { open } = useRunDrawer();
  const { data } = useQuery({ queryKey: keys.run(summary.id), queryFn: () => api.run(summary.id) });
  const run: RunDetail = data ?? { ...summary, promptVersion: "", toolsOffered: [], toolCalls: [], attempts: 0, lastError: null, approvals: [], events: [] };
  const status = STATUS[run.status];
  const final = isFinal(run.status);
  const waiting = run.approvals.filter((a) => a.status === "pending");
  const pauseStep = waiting[0]?.step;
  const held = pauseStep === undefined ? [] : heldTools(run, pauseStep);
  const chips = toolChips(run.events);
  const thinking = latestText(run.events);

  return (
    <article aria-label={`Run ${run.id}`} className="flex flex-col gap-2">
      <div className="flex items-center justify-end gap-2 self-end">
        {run.mode === "readonly" && (
          <span className="rounded-md border border-edge px-1.5 text-[11px] text-muted">read-only</span>
        )}
        <p className="max-w-[80%] rounded-[12px_12px_4px_12px] border border-edge bg-raised px-3 py-2 whitespace-pre-wrap">{run.task}</p>
      </div>

      <div
        className={cn(
          "flex flex-col gap-2.5 rounded-xl border px-3.5 py-3",
          waiting.length ? "border-human-line bg-[#141210]" : "border-line bg-panel",
        )}
      >
        <div className="flex items-center gap-2 text-[12px]">
          {run.status === "running" && <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-live" />}
          <span className={cn("font-medium", TONE_TEXT[status.tone])}>{status.label}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-muted">{runStats(run)}</span>
          <button
            type="button"
            onClick={() => open(run.id)}
            aria-label={`Open run ${run.id}`}
            className="inline-flex items-center gap-0.5 rounded font-mono text-muted hover:text-ink"
          >
            {run.id}
            <ChevronRight aria-hidden className="size-3.5" />
          </button>
        </div>

        {final ? (
          <>
            {run.answer && <Markdown className="line-clamp-6">{run.answer}</Markdown>}
            {run.error && <p className="text-bad-text">{run.error}</p>}
          </>
        ) : (
          thinking && <Markdown className="line-clamp-4 text-ink-2">{thinking}</Markdown>
        )}

        {(chips.length > 0 || held.length > 0) && (
          <ul aria-label="Tool calls" className="flex flex-wrap gap-1.5 font-mono">
            {chips.map((chip, i) => (
              <li
                key={i}
                className={cn(
                  "rounded-md bg-raised px-2 py-0.5 text-[12px]",
                  chip.tone === "bad" ? "text-bad-text" : chip.tone === "muted" ? "text-muted" : "text-ink-2",
                )}
              >
                {chip.label}
              </li>
            ))}
            {held.map((tool) => (
              <li key={`held-${tool}`} className="rounded-md bg-raised px-2 py-0.5 text-[12px] text-muted">
                held · {tool}
              </li>
            ))}
          </ul>
        )}

        {waiting.length > 0 && pauseStep !== undefined && (
          <div className="flex items-center gap-2.5 rounded-lg border border-human bg-human-soft px-3 py-2.5">
            <span className="flex-1 text-[13px]">
              Paused for {waiting.length === 1 ? "an approval" : `${waiting.length} approvals`}:{" "}
              <span className="font-mono">{waiting.map((a) => a.tool).join(", ")}</span>
            </span>
            <button
              type="button"
              onClick={() => review(run.id, pauseStep)}
              className="rounded text-[13px] font-semibold text-human-bright hover:underline"
            >
              Review
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
