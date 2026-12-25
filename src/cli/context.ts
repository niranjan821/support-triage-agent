// What every CLI command gets: the database, somewhere to print, and a way to connect
// the model and tools when it needs to advance a run. Commands never open their own
// connections, so tests can hand them PGlite in memory and the fakes, and run them
// without starting real processes.
import type { Db } from "../db/client.js";
import type { AdvanceDeps } from "../runs/advance.js";

/** Prints one line (or several joined by \n). */
export type Out = (text: string) => void;

import type { Connection } from "../agent/connect.js";
export type { Connection };

export interface CliContext {
  db: Db;
  out: Out;
  /** Connect the model and the tools (Gemini + the MCP server for real). Only called when a run must be advanced. */
  connect(): Promise<Connection>;
  /** Who is deciding, for approvals.decided_by. */
  user: string;
}

/** A command's result: the exit code. 0 = ok. */
export type ExitCode = number;

/** Run fn with a connection, and always close it. */
export async function withConnection<T>(ctx: CliContext, fn: (deps: AdvanceDeps) => Promise<T>): Promise<T> {
  const conn = await ctx.connect();
  try {
    return await fn(conn.deps);
  } finally {
    await conn.close();
  }
}
