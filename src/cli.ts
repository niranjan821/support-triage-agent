// npm run triage -- CASE-1004            triage one case, asking you before every write
// npm run triage -- CASE-1004 --readonly  recommend only, no write tools offered
// npm run chat                            ask the agent anything about the CRM
import "./env.js";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { connectCrm } from "./agent/mcp-client.js";
import { runAgent, type Approver } from "./agent/agent.js";
import { MODEL_CHAIN } from "./llm.js";

const c = { dim: "\x1b[2m", bold: "\x1b[1m", yellow: "\x1b[33m", green: "\x1b[32m", red: "\x1b[31m", cyan: "\x1b[36m", reset: "\x1b[0m" };
const [command, ...rest] = process.argv.slice(2);
const readonly = rest.includes("--readonly");
const rl = readline.createInterface({ input: stdin, output: stdout });

const approve: Approver = async ({ tool, args, warnings }) => {
  console.log(`\n${c.yellow}${c.bold}APPROVAL NEEDED${c.reset} ${c.bold}${tool}${c.reset}`);
  for (const [k, v] of Object.entries(args)) console.log(`  ${c.dim}${k}:${c.reset} ${String(v).replace(/\\n/g, "\n").replace(/\n/g, "\n    ")}`);
  for (const w of warnings) console.log(`  ${c.red}! ${w}${c.reset}`);
  // No answer (input closed, Ctrl+D) means no: a write never happens without a human "yes".
  const answer = (await rl.question(`  Approve? ${c.dim}[y/N]${c.reset} `).catch(() => "")).trim().toLowerCase();
  const yes = answer === "y" || answer === "yes";
  console.log(yes ? `  ${c.green}approved${c.reset}` : `  ${c.red}rejected${c.reset}`);
  return yes;
};

async function run(task: string) {
  const crm = await connectCrm();
  try {
    console.log(`${c.dim}models ${MODEL_CHAIN.join(" → ")} · ${crm.tools.length} MCP tools · mode ${readonly ? "readonly" : "full"}${c.reset}\n`);
    const result = await runAgent(task, {
      crm,
      approve,
      mode: readonly ? "readonly" : "full",
      onEvent: (e) => {
        if (e.kind === "tool") console.log(`${c.cyan}→ ${e.text}${c.reset}`);
        if (e.kind === "thinking") console.log(`${c.dim}${e.text.trim()}${c.reset}`);
      },
    });
    console.log(`\n${c.bold}${result.answer.trim()}${c.reset}`);
    console.log(`\n${c.dim}run ${result.runId} · ${result.status} · ${result.steps} steps · ${result.toolCalls.length} tool calls · ${result.totalTokens} tokens · ${(result.ms / 1000).toFixed(1)}s · audit: logs/audit.jsonl${c.reset}`);
  } finally {
    await crm.close();
  }
}

if (command === "triage") {
  const caseId = rest.find((a) => !a.startsWith("--"));
  if (!caseId) {
    console.error("Usage: npm run triage -- CASE-1004 [--readonly]");
    process.exit(1);
  }
  await run(`Triage support case ${caseId}.`);
} else if (command === "chat") {
  console.log("Ask about cases or accounts (e.g. 'Which open cases are from Enterprise accounts?'). Empty line to quit.");
  for (;;) {
    const q = (await rl.question(`\n${c.bold}you>${c.reset} `)).trim();
    if (!q) break;
    await run(q);
  }
} else {
  console.error("Commands: triage <CASE-ID> [--readonly] | chat");
  process.exit(1);
}
rl.close();
