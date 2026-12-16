// A run is one agent task (e.g. "Triage CASE-1004"), saved in the database so it
// can pause for a human and be continued later by any runner.
// Design: docs/design/pausable-runs.md
import type { Mode } from "../policy.js";

export const RUN_STATUSES = ["queued", "running", "awaiting_approval", "done", "failed", "step_limit", "token_limit"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface Run {
  id: string;
  task: string;
  mode: Mode;
  status: RunStatus;
  step: number;
  /** The model conversation. Plain JSON here: only the agent code knows it's in Gemini's format. */
  contents: unknown[];
  /** The paused turn: its tool calls and the results so far. Shape owned by the agent code. */
  pendingTurn: unknown | null;
  toolCalls: unknown[];
  totalTokens: number;
  suspectedInjection: boolean;
  /** The exact system prompt this run started with. */
  systemPrompt: string;
  /** Short hash of systemPrompt, for spotting which prompt a run used. */
  promptVersion: string;
  toolsOffered: string[];
  answer: string | null;
  error: string | null;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  /** Bumped on every save. The fencing token: a save only applies if this hasn't moved. */
  version: number;
  /** Claims since the run last paused. Used for the retry limit. */
  attempts: number;
  /** Why the last attempt failed, if the runner could say. */
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewRun {
  task: string;
  mode: Mode;
  systemPrompt: string;
  toolsOffered: string[];
  contents: unknown[];
}

/** Fields a runner may change when it saves a checkpoint. */
export interface RunChanges {
  step?: number;
  contents?: unknown[];
  pendingTurn?: unknown | null;
  toolCalls?: unknown[];
  totalTokens?: number;
  suspectedInjection?: boolean;
  answer?: string | null;
  error?: string | null;
}

export interface RunEvent {
  type: string;
  data: Record<string, unknown>;
}
