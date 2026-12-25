// Gemini and the CRM's MCP server (a child process): what a process needs to advance runs.
// Shared by the CLI (connects only when it must advance a run) and the API server (connects once).
import { connectCrm } from "./mcp-client.js";
import { geminiModel } from "./model.js";
import { mcpTools } from "./tools.js";
import type { AdvanceDeps } from "../runs/advance.js";

export interface Connection {
  deps: AdvanceDeps;
  close(): Promise<void>;
}

export async function connectAgent(): Promise<Connection> {
  const crm = await connectCrm();
  return { deps: { model: geminiModel(), tools: mcpTools(crm) }, close: () => crm.close() };
}
