// The API's JSON, as the browser sees it (dates are ISO strings), and one function per route.
// Mirrors src/server/views.ts and the approvals table; kept separate so the web app doesn't
// compile server code.

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";

export interface Approval {
  id: string;
  runId: string;
  step: number;
  callIndex: number;
  tool: string;
  /** Frozen: exactly what runs if approved. */
  args: Record<string, unknown>;
  warnings: string[];
  status: ApprovalStatus;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  expiresAt: string;
  createdAt: string;
}

export type RunStatus = "queued" | "running" | "awaiting_approval" | "done" | "failed" | "step_limit" | "token_limit";

export interface RunSummary {
  id: string;
  task: string;
  mode: "full" | "readonly";
  status: RunStatus;
  step: number;
  totalTokens: number;
  suspectedInjection: boolean;
  answer: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunEvent {
  id: number;
  type: string;
  data: Record<string, unknown>;
  ts: string;
}

/** A tool call that finished, with what it returned. */
export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  write: boolean;
  /** auto = a read, policy = a low-risk write; skipped = held, and not run because its turn was rejected or expired. */
  approval: "auto" | "policy" | "approved" | "rejected" | "expired" | "skipped";
  result: string;
}

export interface RunDetail extends RunSummary {
  promptVersion: string;
  /** The tools the model was offered (read-only runs get no write tools). */
  toolsOffered: string[];
  toolCalls: ToolCall[];
  attempts: number;
  lastError: string | null;
  approvals: Approval[];
  events: RunEvent[];
}

export interface DecideResult {
  approval: Approval;
  runResumed: boolean;
  /** Approvals in the same turn still waiting for a decision. */
  waitingFor: string[];
}

/** A response that wasn't 2xx: the status, and the API's `error` message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers: init.body === undefined ? undefined : { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new ApiError(res.status, body?.error ?? `Request failed (${res.status})`, body);
  return body as T;
}

export const api = {
  runs: (limit: number) => request<{ runs: RunSummary[] }>(`/api/runs?limit=${limit}`).then((b) => b.runs),
  startRun: (body: { task: string; readonly: boolean }) =>
    request<{ run: RunSummary }>("/api/runs", { method: "POST", body }).then((b) => b.run),
  pendingApprovals: () => request<{ approvals: Approval[] }>("/api/approvals").then((b) => b.approvals),
  run: (id: string) => request<RunDetail>(`/api/runs/${encodeURIComponent(id)}`),
  decide: (id: string, body: { decision: "approved" | "rejected"; reason?: string; by: string }) =>
    request<DecideResult>(`/api/approvals/${encodeURIComponent(id)}/decide`, { method: "POST", body }),
  approvalExpiry: () => request<{ seconds: number }>("/api/settings/approval-expiry").then((b) => b.seconds),
  setApprovalExpiry: (seconds: number) =>
    request<{ seconds: number }>("/api/settings/approval-expiry", { method: "PUT", body: { seconds } }),
};

/** TanStack Query keys: one place, so live events and components agree on them. */
export const keys = {
  approvals: ["approvals"] as const,
  runs: ["runs"] as const,
  run: (id: string) => ["run", id] as const,
  approvalExpiry: ["settings", "approval-expiry"] as const,
};
