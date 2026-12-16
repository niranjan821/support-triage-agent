// The tools behind one small interface, so the loop can be tested with fake
// tools. The real ones are the MCP server's (src/mcp/server.ts).
import { IDEMPOTENCY_KEY, IDEMPOTENT_TOOL } from "../mcp/meta.js";
import type { Crm } from "./mcp-client.js";
import type { ToolSpec } from "./model.js";

export interface CallOptions {
  signal?: AbortSignal;
  /** Same key for every attempt at the same call. A tool that supports it writes at most once per key. */
  idempotencyKey?: string;
}

export interface ToolExecutor {
  tools: ToolSpec[];
  call(name: string, args: Record<string, unknown>, opts?: CallOptions): Promise<{ text: string; isError: boolean }>;
}

/** Does this tool dedupe by idempotency key? Only then is retrying an interrupted write safe. */
export const supportsIdempotency = (tool: ToolSpec) => tool._meta?.[IDEMPOTENT_TOOL] === true;

export function mcpTools(crm: Crm): ToolExecutor {
  return {
    tools: crm.tools as ToolSpec[],
    async call(name, args, { signal, idempotencyKey } = {}) {
      // The key goes in _meta, next to the arguments: the model never sees it, and the args stay as approved.
      const _meta = idempotencyKey ? { [IDEMPOTENCY_KEY]: idempotencyKey } : undefined;
      const out = await crm.client.callTool({ name, arguments: args, _meta }, undefined, { signal });
      const text = (out.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
      return { text, isError: !!out.isError };
    },
  };
}
