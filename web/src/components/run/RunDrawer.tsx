// Everything about one run, what `npm run show` prints: status, answer, approvals and who
// decided them, each tool call with its arguments and result, and the full timeline.
// Opens from the chat or an approval group; the run id is in the URL (?run=run_x).
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { api, ApiError, keys, type Approval, type RunDetail } from "../../lib/api";
import { useRunDrawer } from "../../lib/run-drawer";
import { describeEvent, eventTone, formatDuration, runStats, STATUS, TONE_TEXT } from "../../lib/runs";
import { cn } from "../../lib/utils";
import { ArgsView } from "../approvals/ArgsView";
import { Markdown } from "../ui/Markdown";

export function RunDrawer() {
  const { runId, close } = useRunDrawer();
  return (
    <Dialog.Root open={runId !== null} onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/50" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-y-0 right-0 flex w-[min(640px,100vw)] flex-col border-l border-edge bg-ground shadow-2xl focus:outline-none"
        >
          {runId && <RunView runId={runId} />}
          <Dialog.Close
            aria-label="Close"
            className="absolute top-4 right-4 rounded-md p-1 text-muted hover:bg-raised hover:text-ink"
          >
            <X aria-hidden className="size-4" />
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function RunView({ runId }: { runId: string }) {
  const { data: run, error, isPending } = useQuery({ queryKey: keys.run(runId), queryFn: () => api.run(runId) });

  if (isPending || !run) {
    const missing = error instanceof ApiError && error.status === 404;
    return (
      <div className="px-6 pt-5">
        <Dialog.Title className="font-mono text-[13px] text-muted">{runId}</Dialog.Title>
        <p role={error ? "alert" : undefined} className={cn("mt-3 text-[13px]", error ? "text-bad-text" : "text-muted")}>
          {missing ? "There's no run with this id." : error ? "Couldn't load this run." : "Loading…"}
        </p>
      </div>
    );
  }

  const status = STATUS[run.status];
  return (
    <>
      <header className="flex flex-col gap-1.5 border-b border-line px-6 pt-5 pb-4 pr-14">
        <Dialog.Title className="text-[15px] font-semibold whitespace-pre-wrap">{run.task}</Dialog.Title>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
          <span className={cn("font-medium", TONE_TEXT[status.tone])}>{status.label}</span>
          <span className="font-mono text-muted">{run.id}</span>
          <span className="font-mono text-muted">{runStats(run)}</span>
          {run.mode === "readonly" && <span className="rounded-md border border-edge px-1.5 text-muted">read-only</span>}
          {run.suspectedInjection && <span className="text-bad-text">suspected prompt injection</span>}
        </div>
        <p className="text-[12px] text-muted">
          Prompt <span className="font-mono">{run.promptVersion}</span> · started {new Date(run.createdAt).toLocaleString()}
        </p>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-5">
        {run.answer && (
          <Section title="Answer">
            <Markdown>{run.answer}</Markdown>
          </Section>
        )}
        {(run.error || run.lastError) && (
          <Section title="Error">
            <p className="whitespace-pre-wrap text-bad-text">{run.error ?? run.lastError}</p>
          </Section>
        )}
        {run.approvals.length > 0 && (
          <Section title="Approvals">
            <ul className="flex flex-col gap-3">
              {run.approvals.map((a) => (
                <ApprovalRow key={a.id} approval={a} />
              ))}
            </ul>
          </Section>
        )}
        {run.toolCalls.length > 0 && (
          <Section title="Tool calls">
            <ToolCalls run={run} />
          </Section>
        )}
        <Section title="Timeline">
          <Timeline run={run} />
        </Section>
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <h3 className="text-[12px] font-semibold tracking-[0.06em] text-ink-2 uppercase">{title}</h3>
      {children}
    </section>
  );
}

const DECISION_TONE: Record<Approval["status"], string> = {
  pending: "text-human",
  approved: "text-ok",
  rejected: "text-bad-text",
  expired: "text-muted",
};

function ApprovalRow({ approval: a }: { approval: Approval }) {
  return (
    <li className="flex flex-col gap-2 rounded-lg border border-line bg-panel px-3.5 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
        <span className="font-mono">{a.tool}</span>
        <span className={cn("font-medium", DECISION_TONE[a.status])}>{a.status === "pending" ? "waiting" : a.status}</span>
        {a.decidedBy && <span className="text-muted">by {a.decidedBy}</span>}
        <span className="font-mono text-[12px] text-muted">
          step {a.step} · {a.id}
        </span>
      </div>
      {a.reason && <p className="text-[13px] text-ink-2">“{a.reason}”</p>}
      <ArgsView tool={a.tool} args={a.args} />
    </li>
  );
}

function ToolCalls({ run }: { run: RunDetail }) {
  return (
    <ol className="flex flex-col gap-2">
      {run.toolCalls.map((call, i) => (
        <li key={i} className="rounded-lg border border-line bg-panel">
          <details>
            <summary className="flex cursor-pointer items-center gap-2 px-3.5 py-2 text-[13px]">
              <span className="font-mono">{call.tool}</span>
              <span className="text-[12px] text-muted">
                {call.write ? "write" : "read"} · {call.approval}
              </span>
            </summary>
            <div className="flex flex-col gap-2 border-t border-line px-3.5 py-3">
              <Code label="Arguments">{JSON.stringify(call.args, null, 2)}</Code>
              <Code label="Result">{call.result}</Code>
            </div>
          </details>
        </li>
      ))}
    </ol>
  );
}

function Code({ label, children }: { label: string; children: string }) {
  return (
    <div>
      <div className="text-[12px] text-muted">{label}</div>
      <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-ground px-2.5 py-2 font-mono text-[12px] leading-[18px] whitespace-pre-wrap">
        {children}
      </pre>
    </div>
  );
}

function Timeline({ run }: { run: RunDetail }) {
  if (run.events.length === 0) return <p className="text-[13px] text-muted">Nothing yet.</p>;
  const t0 = new Date(run.events[0].ts).getTime();
  return (
    <ol className="flex flex-col gap-1.5 font-mono text-[12px] leading-[18px]">
      {run.events.map((e) => {
        const text = e.type === "model_call" && typeof e.data.text === "string" ? e.data.text.trim() : "";
        const tone = eventTone(e.type);
        return (
          <li key={e.id} className="grid grid-cols-[64px_150px_1fr] gap-x-3">
            <span className="text-muted">+{formatDuration(new Date(e.ts).getTime() - t0)}</span>
            <span className={tone === "muted" ? "text-ink-2" : TONE_TEXT[tone]}>{e.type}</span>
            <span className="break-words text-muted">{describeEvent(e)}</span>
            {text && <Markdown className="col-start-3 font-sans text-[13px] leading-5 text-ink-2">{text}</Markdown>}
          </li>
        );
      })}
    </ol>
  );
}
