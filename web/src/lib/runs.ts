// How a run reads on the page: its status, what it did, and its timeline in words.
// Plain functions over the API's data, shared by the chat feed and the run drawer.
import type { RunDetail, RunEvent, RunStatus } from "./api";

export type Tone = "live" | "human" | "ok" | "bad" | "muted";

export const STATUS: Record<RunStatus, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "muted" },
  running: { label: "Working", tone: "live" },
  awaiting_approval: { label: "Waiting for you", tone: "human" },
  done: { label: "Done", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  step_limit: { label: "Stopped at the step limit", tone: "bad" },
  token_limit: { label: "Stopped at the token limit", tone: "bad" },
};

export const TONE_TEXT: Record<Tone, string> = {
  live: "text-live",
  human: "text-human",
  ok: "text-ok",
  bad: "text-bad-text",
  muted: "text-muted",
};

export const isFinal = (status: RunStatus) => !["queued", "running", "awaiting_approval"].includes(status);

export interface Chip {
  label: string;
  tool: string;
  tone: "ok" | "bad" | "muted";
}

/** One chip per tool call so far, from the timeline (so it updates as calls happen). */
export function toolChips(events: RunEvent[]): Chip[] {
  return events
    .filter((e) => e.type === "tool_call")
    .map((e) => {
      const tool = String(e.data.tool);
      const approval = String(e.data.approval);
      if (e.data.ok === false) return { tool, label: `✗ ${tool}`, tone: "bad" };
      if (approval === "approved") return { tool, label: `✓ ${tool} · approved`, tone: "ok" };
      if (approval === "rejected" || approval === "expired" || approval === "skipped")
        return { tool, label: `${approval} · ${tool}`, tone: "muted" };
      return { tool, label: `✓ ${tool}`, tone: "ok" };
    });
}

/** What the model said most recently, if it said anything (some turns are only tool calls). */
export function latestText(events: RunEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const text = events[i].type === "model_call" ? events[i].data.text : undefined;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return null;
}

/** "4 steps · 6.2k tokens · 14s" for a finished run; "step 3 · 2.1k tokens" before that ("starting" before step 1). */
export function runStats(run: Pick<RunDetail, "status" | "step" | "totalTokens" | "events">): string {
  const end = run.events.find((e) => e.type === "run_end");
  if (end) {
    const steps = Number(end.data.steps);
    return `${steps} ${steps === 1 ? "step" : "steps"} · ${formatTokens(Number(end.data.totalTokens))} tokens · ${formatDuration(Number(end.data.ms))}`;
  }
  if (run.step === 0) return "starting";
  return `step ${run.step} · ${formatTokens(run.totalTokens)} tokens`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

/** "850ms", "14s", "2m 05s", "1h 03m". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Pauses, decisions and guardrails are the point of the demo: they stand out in the timeline. */
export function eventTone(type: string): Tone {
  if (type === "run_claimed") return "live";
  if (["run_paused", "run_resumed", "approval_decided", "approval_expired", "approval_requested", "writes_held"].includes(type)) return "human";
  if (type === "guardrail") return "bad";
  return "muted";
}

/** One line per event, the same words as `npm run show`. */
export function describeEvent(e: Pick<RunEvent, "type" | "data">): string {
  const d = e.data;
  switch (e.type) {
    case "run_start":
      return `${d.mode} · ${d.model}`;
    case "model_call":
      return `step ${d.step} · ${Number(d.inputTokens) + Number(d.outputTokens)} tokens · ${formatDuration(Number(d.ms))}`;
    case "tool_call":
      return `${d.tool} · ${d.approval}${d.approver ? ` by ${d.approver}` : ""}${d.ok === false ? " · error" : ""}`;
    case "approval_requested":
      return `${d.tool} · ${d.approvalId}`;
    case "run_paused":
      return `waiting for ${d.waitingFor}`;
    case "writes_held":
      return `${((d.tools as string[]) ?? []).join(", ")} held until the decision`;
    case "approval_decided":
      return `${d.tool} ${d.decision} by ${d.by}${d.reason ? `: "${d.reason}"` : ""}`;
    case "approval_expired":
      return `${d.tool} · ${d.approvalId}`;
    case "run_claimed":
      return `by ${d.owner} · attempt ${d.attempt}`;
    case "run_resumed":
      return `after step ${d.step}`;
    case "guardrail":
      return `${d.rule}: ${d.detail}`;
    case "run_end":
      return `${d.status} · ${d.steps} steps · ${formatTokens(Number(d.totalTokens))} tokens`;
    default:
      return JSON.stringify(d);
  }
}
