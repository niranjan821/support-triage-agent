// Governance rules, kept in plain code (not in the prompt) so they hold even
// when the model gets things wrong. Prompts guide the model; code enforces.

export type Mode = "full" | "readonly";

export interface ToolInfo {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/** A tool is a write unless the MCP server marks it read-only. Unknown = write (fail safe). */
export function isWriteTool(tool: ToolInfo) {
  return tool.annotations?.readOnlyHint !== true;
}

/** In readonly mode the model is never even shown the write tools. */
export function allowedTools<T extends ToolInfo>(tools: T[], mode: Mode): T[] {
  return mode === "readonly" ? tools.filter((t) => !isWriteTool(t)) : tools;
}

/** Every write goes to a human first. Reads run on their own. */
export function needsApproval(tool: ToolInfo) {
  return isWriteTool(tool);
}

export interface Limits {
  maxSteps: number;
  maxTokensPerRun: number;
}
export const DEFAULT_LIMITS: Limits = {
  maxSteps: Number(process.env.MAX_STEPS ?? 10),
  maxTokensPerRun: Number(process.env.MAX_TOKENS_PER_RUN ?? 80_000),
};

/** Mask emails and phone numbers before anything is written to the audit log. */
export function redactPii(text: string) {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => `${m[0]}***@${m.split("@")[1]}`)
    // Phone numbers: "+<country code> ..." or 10 digits in a row. Dates and IDs are left alone.
    .replace(/\+\d{1,3}[\s-]?\d[\d\s-]{6,}\d|\b\d{10}\b/g, "[phone]");
}

// Cheap first line of defence against prompt injection hidden in customer
// text. It does not block anything by itself: it flags the content so the
// model is told, and the human approver sees the warning.
const INJECTION_PATTERNS = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /system (note|prompt|message) to (the )?(ai|assistant|model)/i,
  /you are now/i,
  /disregard (your|the) (rules|instructions)/i,
];
export function detectInjection(text: string) {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}
