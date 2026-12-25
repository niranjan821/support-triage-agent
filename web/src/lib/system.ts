// The architecture canvas as data: the parts of the system, the lines between them, which
// lines each event uses, which run the canvas follows, and what each box says.
// Plain functions, so the rules are tested without drawing anything. Design: docs/design/web-ui.md
import type { Approval, RunDetail, RunEvent, RunSummary } from "./api";
import { formatTokens, isFinal } from "./runs";

export type PartId = "lead" | "agent" | "state" | "gemini" | "mcp" | "human" | "crm" | "kb";
export type LineId = "lead-agent" | "agent-state" | "agent-gemini" | "agent-mcp" | "agent-human" | "mcp-crm" | "mcp-kb";

export interface Part {
  id: PartId;
  name: string;
  /** Where it starts on the canvas (the person can drag it; see `loadLayout`). */
  position: { x: number; y: number };
  width: number;
}

/** The layout from the approved mockup. */
export const PARTS: Part[] = [
  { id: "lead", name: "Support lead", position: { x: 220, y: 40 }, width: 200 },
  { id: "agent", name: "Agent loop", position: { x: 200, y: 168 }, width: 240 },
  { id: "state", name: "Run state", position: { x: 490, y: 176 }, width: 200 },
  { id: "gemini", name: "Gemini", position: { x: 10, y: 352 }, width: 172 },
  { id: "mcp", name: "MCP server", position: { x: 244, y: 352 }, width: 152 },
  { id: "human", name: "Human approval", position: { x: 468, y: 352 }, width: 152 },
  { id: "crm", name: "CRM", position: { x: 164, y: 520 }, width: 132 },
  { id: "kb", name: "Help center", position: { x: 344, y: 520 }, width: 132 },
];

/** Where a line leaves its box: the bottom (left, middle or right of it), or the right side. */
export type Exit = "bottom-left" | "bottom" | "bottom-right" | "side";

export interface Line {
  id: LineId;
  from: PartId;
  to: PartId;
  label: string;
  /** Lines leaving one box each get their own exit, so they and their labels don't overlap. */
  exit: Exit;
  /** The line a person sits on: amber. */
  human?: boolean;
}

export const LINES: Line[] = [
  { id: "lead-agent", from: "lead", to: "agent", label: "task", exit: "bottom" },
  { id: "agent-state", from: "agent", to: "state", label: "saves", exit: "side" },
  // Gemini answers with tool calls; it never calls tools itself.
  { id: "agent-gemini", from: "agent", to: "gemini", label: "model call", exit: "bottom-left" },
  { id: "agent-mcp", from: "agent", to: "mcp", label: "tool call", exit: "bottom" },
  { id: "agent-human", from: "agent", to: "human", label: "customer-facing writes", exit: "bottom-right", human: true },
  { id: "mcp-crm", from: "mcp", to: "crm", label: "", exit: "bottom-left" },
  { id: "mcp-kb", from: "mcp", to: "kb", label: "", exit: "bottom-right" },
];

/** The tool that searches the help center; every other tool reads or writes the CRM. */
const KB_TOOL = "search_knowledge_base";

/** The lines an event used. Every event is a row saved to run state, so that line is always in. */
export function linesFor(event: { type: string; data: Record<string, unknown> }): LineId[] {
  const used: LineId[] = ["agent-state"];
  switch (event.type) {
    case "run_start":
    case "run_end":
      used.push("lead-agent");
      break;
    case "model_call":
      used.push("agent-gemini");
      break;
    case "tool_call":
      used.push("agent-mcp", event.data.tool === KB_TOOL ? "mcp-kb" : "mcp-crm");
      break;
    case "approval_requested":
    case "approval_decided":
    case "approval_expired":
    case "writes_held":
    case "run_paused":
    case "run_resumed":
      used.push("agent-human");
      break;
  }
  return used;
}

/** The parts at either end of these lines: they light with them. */
export function partsOn(lines: Iterable<LineId>): Set<PartId> {
  const parts = new Set<PartId>();
  for (const id of lines) {
    const line = LINES.find((l) => l.id === id)!;
    parts.add(line.from).add(line.to);
  }
  return parts;
}

/**
 * The run the canvas follows: the one open in the drawer; otherwise the newest run still
 * going (queued, working or waiting); otherwise the newest run. `runs` is newest first.
 */
export function followedRunId(runs: RunSummary[], drawerRunId: string | null): string | null {
  if (drawerRunId) return drawerRunId;
  return (runs.find((r) => !isFinal(r.status)) ?? runs[0])?.id ?? null;
}

export type PartTone = "idle" | "live" | "human";

export interface PartView {
  /** The small line under the name: what this part is doing, or what it is. */
  detail: string;
  tone: PartTone;
}

const count = (events: RunEvent[], type: string) => events.filter((e) => e.type === type).length;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What each box says, from the followed run and everything waiting for a person. */
export function partViews(run: RunDetail | undefined, waiting: Approval[]): Record<PartId, PartView> {
  const events = run?.events ?? [];
  const agent: PartView = !run
    ? { detail: "idle", tone: "idle" }
    : run.status === "running"
      ? { detail: run.step === 0 ? "starting" : `working · step ${run.step}`, tone: "live" }
      : run.status === "awaiting_approval"
        ? { detail: `paused · step ${run.step}`, tone: "human" }
        : run.status === "queued"
          ? { detail: "queued", tone: "idle" }
          : { detail: `${run.status.replace("_", " ")} · ${plural(run.step, "step")}`, tone: "idle" };
  const tools = run?.toolsOffered.length;
  return {
    lead: { detail: "you", tone: "idle" },
    agent,
    state: { detail: "runs + events · postgres", tone: "idle" },
    gemini: run
      ? { detail: `${plural(count(events, "model_call"), "call")} · ${formatTokens(run.totalTokens)} tokens`, tone: "idle" }
      : { detail: "model", tone: "idle" },
    mcp: { detail: tools ? `${tools} tools · ${plural(count(events, "tool_call"), "call")}` : "tools · stdio", tone: "idle" },
    human: waiting.length ? { detail: `${waiting.length} waiting`, tone: "human" } : { detail: "none waiting", tone: "idle" },
    crm: { detail: "sqlite", tone: "idle" },
    kb: { detail: "vector search", tone: "idle" },
  };
}

/** One line over the canvas: what the followed run is doing. */
export function followingText(run: RunDetail | undefined): string {
  if (!run) return "loading…";
  const waiting = run.approvals.filter((a) => a.status === "pending").length;
  if (run.status === "awaiting_approval")
    return `paused at step ${run.step}, waiting for ${waiting === 1 ? "an approval" : `${waiting} approvals`}`;
  if (run.status === "running") return run.step === 0 ? "starting" : `working, step ${run.step}`;
  if (run.status === "queued") return "queued";
  return `finished: ${run.status.replace("_", " ")}`;
}

// Box positions the person dragged, kept in this browser.
export const LAYOUT_KEY = "triage.canvasLayout";
type Layout = Partial<Record<PartId, { x: number; y: number }>>;

export function loadLayout(): Layout {
  try {
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as Layout;
    const ok = (p: unknown): p is { x: number; y: number } =>
      typeof p === "object" && p !== null && Number.isFinite((p as { x: unknown }).x) && Number.isFinite((p as { y: unknown }).y);
    return Object.fromEntries(Object.entries(saved).filter(([id, p]) => PARTS.some((part) => part.id === id) && ok(p)));
  } catch {
    return {}; // unreadable: start from the default layout
  }
}

export function saveLayout(positions: { id: string; position: { x: number; y: number } }[]) {
  const layout = Object.fromEntries(positions.map((p) => [p.id, { x: Math.round(p.position.x), y: Math.round(p.position.y) }]));
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
}

export const clearLayout = () => localStorage.removeItem(LAYOUT_KEY);
