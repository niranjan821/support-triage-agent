// One write waiting for a person: what it will do, when it expires, approve or reject.
// The buttons wait for the server's answer: the card never shows a decision that didn't happen.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useId, useState } from "react";
import { api, ApiError, keys, type Approval } from "../../lib/api";
import { useDecider } from "../../lib/decider";
import { formatRemaining } from "../../lib/time";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { ArgsView } from "./ArgsView";

export interface Notice {
  tone: "info" | "warn";
  text: string;
}

/** What to tell the person when the server says the decision can't be made. */
export function noticeFor(err: unknown, approval: Approval): Notice | null {
  if (!(err instanceof ApiError)) return null;
  const now = (err.body as { approval?: Approval } | null)?.approval;
  if (err.status === 409) {
    const who = now?.decidedBy ? ` by ${now.decidedBy}` : "";
    return { tone: "info", text: `${approval.tool} was already ${now?.status ?? "decided"}${who}.` };
  }
  if (err.status === 410) {
    return { tone: "warn", text: `${approval.tool} expired before anyone decided. The run continued without it.` };
  }
  if (err.status === 404) return { tone: "warn", text: `${approval.tool} no longer exists.` };
  return null;
}

export function ApprovalCard(props: { approval: Approval; now: number; onNotice(notice: Notice): void }) {
  const { approval, now } = props;
  const queryClient = useQueryClient();
  const { ensureName } = useDecider();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const reasonId = useId();

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: keys.approvals });
    void queryClient.invalidateQueries({ queryKey: keys.run(approval.runId) });
  };

  const decide = useMutation({
    mutationFn: async (decision: "approved" | "rejected") => {
      const by = await ensureName();
      if (!by) return null; // closed the name dialog: nothing happens
      return api.decide(approval.id, { decision, by, reason: decision === "rejected" ? reason.trim() || undefined : undefined });
    },
    onMutate: () => setFailed(null),
    onSuccess: (result) => {
      if (result) refresh();
    },
    onError: (err) => {
      const notice = noticeFor(err, approval);
      if (notice) {
        props.onNotice(notice);
        refresh();
      } else {
        setFailed("Couldn't save the decision. Try again.");
      }
    },
  });

  const left = new Date(approval.expiresAt).getTime() - now;
  const busy = decide.isPending;

  return (
    <article aria-label={`${approval.tool} waiting for a decision`} className="flex flex-col gap-2.5 px-3.5 py-3">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[13px] font-medium text-human">{approval.tool}</span>
        <span className="flex-1" />
        <span className={cn("font-mono text-[12px]", left < 3_600_000 ? "text-bad" : "text-muted")}>
          {left > 0 ? `expires in ${formatRemaining(left)}` : "expiring"}
        </span>
      </div>

      {approval.warnings.map((warning) => (
        <div
          key={warning}
          className="flex items-start gap-2 rounded-lg border border-bad-line bg-bad-soft px-2.5 py-2 text-[12px] leading-[17px] text-bad-text"
        >
          <TriangleAlert aria-hidden className="mt-px size-3.5 flex-none text-bad" />
          <span>{warning}</span>
        </div>
      ))}

      <ArgsView tool={approval.tool} args={approval.args} />

      {failed && (
        <p role="alert" className="text-[12px] text-bad-text">
          {failed}
        </p>
      )}

      {rejecting ? (
        <>
          <label htmlFor={reasonId} className="text-[12px] text-ink-2">
            Why reject? The agent is told, and tries another way.
          </label>
          <textarea
            id={reasonId}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={1000}
            autoFocus
            className="h-16 resize-y rounded-lg border border-human bg-ground px-2.5 py-2 text-[13px] text-ink outline-none"
          />
          <div className="flex gap-2">
            <Button variant="danger" className="flex-1" disabled={busy} onClick={() => decide.mutate("rejected")}>
              {busy ? "Sending…" : "Send rejection"}
            </Button>
            <Button className="flex-1" disabled={busy} onClick={() => setRejecting(false)}>
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <div className="flex gap-2">
          <Button variant="approve" className="flex-1" disabled={busy} onClick={() => decide.mutate("approved")}>
            {busy ? "Approving…" : "Approve"}
          </Button>
          <Button className="flex-1" disabled={busy} onClick={() => setRejecting(true)}>
            Reject…
          </Button>
        </div>
      )}
    </article>
  );
}
