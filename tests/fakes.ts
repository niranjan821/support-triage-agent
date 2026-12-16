// Fake model and tools, so the agent loop can be tested without an API key or MCP.
import type { ModelClient, ToolSpec } from "../src/agent/model.js";
import type { CallOptions, ToolExecutor } from "../src/agent/tools.js";

export interface ScriptedTurn {
  text?: string;
  calls?: { name: string; args?: Record<string, unknown> }[];
  tokens?: number;
}

/** Plays back a script, one turn per generate() call. Counts calls and records what it was sent. */
export function fakeModel(script: ScriptedTurn[]) {
  let next = 0;
  const model = {
    calls: 0,
    systems: [] as string[],
    seen: [] as unknown[][],
    async generate({ system, contents }: { system: string; contents: unknown[] }) {
      model.calls++;
      model.systems.push(system);
      model.seen.push(structuredClone(contents));
      const turn = script[next++] ?? { text: "(script ended)" };
      const calls = (turn.calls ?? []).map((c, k) => ({ id: `call_${next}_${k}`, name: c.name, args: c.args ?? {} }));
      return {
        content: { role: "model", text: turn.text ?? "", calls },
        text: turn.text ?? "",
        calls,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: turn.tokens ?? 100 },
        model: "fake",
      };
    },
    userMessage: (text: string) => ({ role: "user", text }),
    toolResultsMessage: (results: unknown[]) => ({ role: "tool", results }),
  } satisfies ModelClient & Record<string, unknown>;
  return model;
}

const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false };
export const FAKE_TOOL_SPECS: ToolSpec[] = [
  { name: "get_case", inputSchema: { type: "object" }, annotations: READ },
  { name: "search_knowledge_base", inputSchema: { type: "object" }, annotations: READ },
  { name: "update_case", inputSchema: { type: "object" }, annotations: WRITE },
  { name: "send_reply", inputSchema: { type: "object" }, annotations: WRITE },
  { name: "escalate_case", inputSchema: { type: "object" }, annotations: WRITE },
];

type Handler = (args: Record<string, unknown>, signal?: AbortSignal, opts?: CallOptions) => string | Promise<string>;

/** Fake tools that log every call. A handler can return a result, wait, or throw (a simulated crash). */
export function fakeTools(handlers: Partial<Record<string, Handler>> = {}, specs = FAKE_TOOL_SPECS) {
  const log: { name: string; args: Record<string, unknown>; idempotencyKey?: string }[] = [];
  const tools = {
    tools: specs,
    log,
    async call(name: string, args: Record<string, unknown>, opts: CallOptions = {}) {
      log.push({ name, args, ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}) });
      const handler = handlers[name];
      return { text: handler ? await handler(args, opts.signal, opts) : `${name} ok`, isError: false };
    },
  } satisfies ToolExecutor & Record<string, unknown>;
  return tools;
}

/** A handler that throws the first time it's called, like a process dying mid-call. */
export function crashOnce(then: Handler = () => "ok"): Handler {
  let crashed = false;
  return (args, signal, opts) => {
    if (!crashed) {
      crashed = true;
      throw new Error("simulated crash");
    }
    return then(args, signal, opts);
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
