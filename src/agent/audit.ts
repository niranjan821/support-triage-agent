// Append-only audit trail: one JSON line per event, PII masked.
// Answers "what did the agent do, who approved it, and what did it cost?"
import fs from "node:fs";
import path from "node:path";
import { redactPii } from "../policy.js";

export const AUDIT_PATH = path.resolve(process.env.AUDIT_PATH ?? "logs/audit.jsonl");

export type AuditEvent =
  | { type: "run_start"; task: string; model: string; mode: string }
  | { type: "model_call"; step: number; model: string; inputTokens: number; outputTokens: number; ms: number; text?: string }
  | { type: "tool_call"; step: number; tool: string; args: unknown; write: boolean; approval: "auto" | "policy" | "approved" | "rejected" | "expired" | "skipped"; approver?: string; ok?: boolean; ms?: number }
  | { type: "approval_requested"; step: number; approvalId: string; tool: string; expiresAt: string }
  | { type: "run_paused"; step: number; waitingFor: number }
  | { type: "writes_held"; step: number; tools: string[] }
  | { type: "guardrail"; step: number; rule: string; detail: string }
  | { type: "run_end"; status: string; steps: number; totalTokens: number; ms: number };

export function audit(runId: string, event: AuditEvent) {
  fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), runId, ...event });
  fs.appendFileSync(AUDIT_PATH, redactPii(line) + "\n");
}
