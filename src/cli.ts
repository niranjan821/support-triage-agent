// The command line. Each command lives in src/cli/ and gets a CliContext; this file only
// parses arguments, opens the database once, and wires in the real model and tools.
//
// npm run triage -- CASE-1004 [--readonly] [--detach]   start a run; at a pause, ask here (or leave it waiting)
// npm run chat                                         ask the agent anything about the CRM
// npm run runs                                         recent runs and the approvals waiting
// npm run show -- run_x                                one run's approvals and timeline
// npm run approve -- apr_x [--by alice]                approve; a resumed run is advanced here
// npm run reject  -- apr_x [--reason "..."] [--by alice]
// npm run settings -- approval-expiry [2m]             show or change a setting
// npm run sweep                                        one pass: expire, give up, advance stuck runs
// npm run worker                                       sweep every few seconds until Ctrl+C
import "./env.js";
import os from "node:os";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { connectCrm } from "./agent/mcp-client.js";
import { geminiModel } from "./agent/model.js";
import { mcpTools } from "./agent/tools.js";
import { DbBusyError, openDb } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import type { CliContext, Connection } from "./cli/context.js";
import { decideCommand } from "./cli/decide.js";
import { c } from "./cli/format.js";
import { runsCommand, showCommand } from "./cli/runs.js";
import { settingsCommand } from "./cli/settings.js";
import { askCommand } from "./cli/triage.js";
import { sweepCommand, workerCommand } from "./cli/worker.js";

const USAGE = `Commands:
  triage <CASE-ID> [--readonly] [--detach]
  chat
  runs
  show <run-id>
  approve <approval-id> [--by name]
  reject <approval-id> [--reason "..."] [--by name]
  settings [approval-expiry [duration]]
  sweep
  worker`;

const [command, ...argv] = process.argv.slice(2);
const { values: flags, positionals } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    readonly: { type: "boolean" },
    detach: { type: "boolean" },
    reason: { type: "string" },
    by: { type: "string" },
  },
});

/** Gemini and the CRM's MCP server (a child process), connected only when a run must be advanced. */
async function connect(): Promise<Connection> {
  const crm = await connectCrm();
  return { deps: { model: geminiModel(), tools: mcpTools(crm) }, close: () => crm.close() };
}

const usage = (line: string) => {
  console.error(line);
  return 1;
};

const db = await openDb().catch((err) => {
  if (!(err instanceof DbBusyError)) throw err;
  console.error(c.red(err.message));
  process.exit(1);
});
let code = 1;
try {
  await migrate(db);
  const ctx: CliContext = { db, out: (t) => console.log(t), connect, user: os.userInfo().username };
  const interactive = Boolean(process.stdin.isTTY) && !flags.detach;

  switch (command) {
    case "triage": {
      const caseId = positionals[0];
      if (!caseId) {
        code = usage("Usage: npm run triage -- CASE-1004 [--readonly] [--detach]");
        break;
      }
      const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
      try {
        code = await askCommand(ctx, `Triage support case ${caseId}.`, { readonly: flags.readonly, interactive, rl });
      } finally {
        rl?.close();
      }
      break;
    }
    case "chat": {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log("Ask about cases or accounts (e.g. 'Which open cases are from Enterprise accounts?'). Empty line to quit.");
        for (;;) {
          const q = (await rl.question(`\n${c.bold("you>")} `).catch(() => "")).trim();
          if (!q) break;
          code = await askCommand(ctx, q, { readonly: flags.readonly, interactive, rl });
        }
        code = 0;
      } finally {
        rl.close();
      }
      break;
    }
    case "runs":
      code = await runsCommand(ctx);
      break;
    case "show":
      code = positionals[0] ? await showCommand(ctx, positionals[0]) : usage("Usage: npm run show -- run_x");
      break;
    case "approve":
    case "reject": {
      const id = positionals[0];
      code = id
        ? await decideCommand(ctx, id, command === "approve" ? "approved" : "rejected", { reason: flags.reason, by: flags.by })
        : usage(`Usage: npm run ${command} -- apr_x${command === "reject" ? ' [--reason "..."]' : ""}`);
      break;
    }
    case "settings":
      code = await settingsCommand(ctx, positionals);
      break;
    case "sweep":
      code = await sweepCommand(ctx);
      break;
    case "worker":
      code = await workerCommand(ctx);
      break;
    default:
      code = usage(USAGE);
  }
} finally {
  await db.close();
}
process.exit(code);
