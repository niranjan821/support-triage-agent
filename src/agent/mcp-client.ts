// Starts the MCP server as a child process and connects to it over stdio,
// the same way Claude Desktop or Cursor would.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

export async function connectCrm(opts: { dbPath?: string } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath, // node
    args: ["--import", "tsx", path.resolve("src/mcp/server.ts")],
    env: {
      ...(process.env as Record<string, string>),
      NODE_NO_WARNINGS: "1",
      ...(opts.dbPath ? { DB_PATH: opts.dbPath } : {}),
    },
    stderr: "inherit",
  });
  const client = new Client({ name: "triage-agent", version: "1.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  return { client, tools, close: () => client.close() };
}

export type Crm = Awaited<ReturnType<typeof connectCrm>>;
