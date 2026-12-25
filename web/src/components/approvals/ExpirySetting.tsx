import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { api, keys } from "../../lib/api";
import { formatRemaining } from "../../lib/time";

const CHOICES = [
  { seconds: 120, label: "2 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 86400, label: "24 hours" },
  { seconds: 604800, label: "7 days" },
];

/** How long a new approval waits before it expires. Waiting ones keep their deadline. */
export function ExpirySetting() {
  const id = useId();
  const queryClient = useQueryClient();
  const { data: seconds } = useQuery({ queryKey: keys.approvalExpiry, queryFn: api.approvalExpiry });
  const save = useMutation({
    mutationFn: api.setApprovalExpiry,
    onSuccess: ({ seconds }) => queryClient.setQueryData(keys.approvalExpiry, seconds),
  });
  const choices =
    seconds === undefined || CHOICES.some((c) => c.seconds === seconds)
      ? CHOICES
      : [...CHOICES, { seconds, label: formatRemaining(seconds * 1000) }];

  return (
    <div className="flex flex-wrap items-center gap-2.5 border-t border-line px-5 py-3 text-[12px] text-muted">
      <label htmlFor={id}>New approvals expire after</label>
      <select
        id={id}
        value={seconds ?? ""}
        disabled={seconds === undefined || save.isPending}
        onChange={(e) => save.mutate(Number(e.target.value))}
        className="h-7 rounded-md border border-edge bg-panel px-1.5 text-[12px] text-ink"
      >
        {seconds === undefined && <option value="">…</option>}
        {choices.map((c) => (
          <option key={c.seconds} value={c.seconds}>
            {c.label}
          </option>
        ))}
      </select>
      {save.isError && <span role="alert" className="text-bad-text">Couldn't save. Try again.</span>}
    </div>
  );
}
