// Which status changes a run may make. Checked in code before every status
// change, so a bug like "resume a finished run" fails loudly instead of
// quietly corrupting the run.
//
//   queued ─► running ──► awaiting_approval ──► running (after decide())
//                │
//                └─► done | failed | step_limit | token_limit   (final)
import type { RunStatus } from "./types.js";

const ALLOWED: Record<RunStatus, readonly RunStatus[]> = {
  queued: ["running"],
  running: ["running", "awaiting_approval", "done", "failed", "step_limit", "token_limit"],
  awaiting_approval: ["running"],
  done: [],
  failed: [],
  step_limit: [],
  token_limit: [],
};

export const FINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["done", "failed", "step_limit", "token_limit"]);

export class InvalidTransitionError extends Error {
  constructor(readonly from: RunStatus, readonly to: RunStatus) {
    super(`A run can't go from '${from}' to '${to}'`);
    this.name = "InvalidTransitionError";
  }
}

export function canTransition(from: RunStatus, to: RunStatus) {
  return ALLOWED[from].includes(to);
}

export function assertTransition(from: RunStatus, to: RunStatus) {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}
