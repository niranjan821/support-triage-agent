// Everything waiting for a person, grouped by turn, most urgent first.
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useState } from "react";
import { api, keys, type Approval } from "../../lib/api";
import { useNow } from "../../lib/time";
import { cn } from "../../lib/utils";
import { ApprovalGroup } from "./ApprovalGroup";
import type { Notice } from "./ApprovalCard";
import { ExpirySetting } from "./ExpirySetting";

interface Group {
  runId: string;
  step: number;
  approvals: Approval[];
}

/** One group per run and step (a turn), the soonest to expire first. */
export function groupByTurn(approvals: Approval[]): Group[] {
  const groups = new Map<string, Group>();
  for (const a of approvals) {
    const key = `${a.runId}:${a.step}`;
    const group = groups.get(key) ?? { runId: a.runId, step: a.step, approvals: [] };
    group.approvals.push(a);
    groups.set(key, group);
  }
  const soonest = (g: Group) => Math.min(...g.approvals.map((a) => new Date(a.expiresAt).getTime()));
  return [...groups.values()]
    .map((g) => ({ ...g, approvals: g.approvals.sort((a, b) => a.callIndex - b.callIndex) }))
    .sort((a, b) => soonest(a) - soonest(b));
}

export function ApprovalsPanel() {
  const now = useNow();
  const { data: approvals, isPending, isError, refetch } = useQuery({ queryKey: keys.approvals, queryFn: api.pendingApprovals });
  const [notices, setNotices] = useState<(Notice & { key: number })[]>([]);
  const addNotice = (n: Notice) => setNotices((all) => [...all, { ...n, key: Date.now() + Math.random() }]);
  const groups = groupByTurn(approvals ?? []);

  return (
    <aside aria-label="Approvals" className="flex min-h-0 flex-col border-line max-lg:border-b lg:border-r">
      <div className="flex items-center gap-2.5 px-5 pt-4 pb-3">
        <h2 className="text-[13px] font-semibold tracking-[0.06em] text-ink-2 uppercase">Approvals</h2>
        {approvals && approvals.length > 0 && (
          <span className="rounded-full bg-human px-2 text-[12px] font-semibold text-ground">{approvals.length} waiting</span>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
        {notices.length > 0 && (
          <ul aria-label="Notices" className="flex flex-col gap-2">
            {notices.map((n) => (
              <li
                key={n.key}
                role="status"
                className={cn(
                  "flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px]",
                  n.tone === "warn" ? "border-human-line bg-human-soft text-human-bright" : "border-edge bg-raised text-ink-2",
                )}
              >
                <span className="flex-1">{n.text}</span>
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => setNotices((all) => all.filter((x) => x.key !== n.key))}
                  className="rounded p-0.5 text-muted hover:text-ink"
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}

        {isPending && <p className="px-1 text-[13px] text-muted">Loading…</p>}
        {isError && (
          <p role="alert" className="px-1 text-[13px] text-bad-text">
            Couldn't load approvals.{" "}
            <button type="button" onClick={() => void refetch()} className="underline">
              Retry
            </button>
          </p>
        )}
        {approvals && groups.length === 0 && (
          <p className="px-1 text-[13px] leading-5 text-muted">
            Nothing waiting. When the agent wants to email a customer or escalate a case, it shows up here.
          </p>
        )}
        {groups.map((g) => (
          <ApprovalGroup key={`${g.runId}:${g.step}`} {...g} now={now} onNotice={addNotice} />
        ))}
      </div>

      <ExpirySetting />
    </aside>
  );
}
