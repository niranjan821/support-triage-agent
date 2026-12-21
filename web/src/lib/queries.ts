// Queries more than one part of the page reads. One definition each, so they share one cache
// entry and one request.
import { useQuery } from "@tanstack/react-query";
import { api, keys } from "./api";

/** How many runs the chat shows (and the canvas picks from). */
export const RECENT_RUNS = 10;

/** The latest runs from anywhere, newest first. */
export const useRecentRuns = () => useQuery({ queryKey: keys.runs, queryFn: () => api.runs(RECENT_RUNS) });

/** Everything waiting for a person. */
export const usePendingApprovals = () => useQuery({ queryKey: keys.approvals, queryFn: api.pendingApprovals });

/** One run, with its approvals and timeline. */
export const useRun = (runId: string | null) =>
  useQuery({ queryKey: keys.run(runId ?? ""), queryFn: () => api.run(runId!), enabled: runId !== null });
