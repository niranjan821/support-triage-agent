// What the API sends for a run. The model conversation (`contents`), the paused turn and the
// full system prompt stay inside the agent: they're large, in Gemini's own format, and the UI
// doesn't need them. The prompt version says which prompt a run used.
import type { ToolCallRecord } from "../runs/advance.js";
import type { Approval } from "../runs/approvals.js";
import type { StoredEvent } from "../runs/store.js";
import type { Run } from "../runs/types.js";

export function runSummary(run: Run) {
  return {
    id: run.id,
    task: run.task,
    mode: run.mode,
    status: run.status,
    step: run.step,
    totalTokens: run.totalTokens,
    suspectedInjection: run.suspectedInjection,
    answer: run.answer,
    error: run.error,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function runDetail(run: Run, approvals: Approval[], events: StoredEvent[]) {
  return {
    ...runSummary(run),
    promptVersion: run.promptVersion,
    toolsOffered: run.toolsOffered,
    toolCalls: run.toolCalls as ToolCallRecord[],
    attempts: run.attempts,
    lastError: run.lastError,
    leaseOwner: run.leaseOwner,
    leaseUntil: run.leaseUntil,
    approvals,
    events,
  };
}

export type RunSummary = ReturnType<typeof runSummary>;
export type RunDetail = ReturnType<typeof runDetail>;
