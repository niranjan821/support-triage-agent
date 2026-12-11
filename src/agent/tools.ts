// The tools behind one small interface, so the loop can be tested with fake
// tools. The real ones are the MCP server's (src/mcp/server.ts).
import type { Crm } from "./mcp-client.js";
import type { ToolSpec } from "./model.js";

export interface ToolExecutor {
  tools: ToolSpec[];
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>;
}

export function mcpTools(crm: Crm): ToolExecutor {
  return {
    tools: crm.tools as ToolSpec[],
    async call(name, args, signal) {
      const out = await crm.client.callTool({ name, arguments: args }, undefined, { signal });
      const text = (out.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
      return { text, isError: !!out.isError };
    },
  };
}
