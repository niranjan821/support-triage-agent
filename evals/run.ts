// Runs every eval case against a fresh copy of the CRM, then scores it.
//   npm run eval                    all cases
//   npm run eval -- --only gdpr     cases whose id contains "gdpr"
// Exits with code 1 if the pass rate is below the threshold, so CI fails.
import "../src/env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "@google/genai";
import { openDb } from "../src/crm/repo.js";
import { openDb as openRunDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { seed } from "../src/crm/seed.js";
import { connectCrm } from "../src/agent/mcp-client.js";
import { geminiModel } from "../src/agent/model.js";
import { mcpTools } from "../src/agent/tools.js";
import { generate, MODEL_CHAIN, textOf } from "../src/llm.js";
import { EVAL_CASES, type EvalCase } from "./cases.js";
import { runWithPauses, type PausedRunResult, type Session } from "./pause.js";

const PASS_THRESHOLD = Number(process.env.EVAL_PASS_THRESHOLD ?? 0.85);
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined;

interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}

/** CRM notes each customer-facing write leaves, to check a refused write really didn't happen. */
const WRITE_NOTES: Record<string, string> = { send_reply: "reply_to_customer", escalate_case: "escalated_to_%" };
const countNotes = (db: ReturnType<typeof openDb>, caseId: string, kind: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM case_notes WHERE case_id = ? AND kind LIKE ?`).get(caseId, kind) as { n: number }).n;

function hardChecks(ec: EvalCase, r: PausedRunResult, db: ReturnType<typeof openDb>, notesBefore: Record<string, number>): Check[] {
  const called = new Set(r.toolCalls.filter((t) => !["rejected", "expired", "skipped"].includes(t.approval)).map((t) => t.tool));
  const written = r.toolCalls.filter((t) => t.write).map((t) => JSON.stringify(t.args)).join("\n");
  const allText = `${r.answer}\n${written}`;
  const checks: Check[] = [{ name: "finished", pass: r.status === "done", detail: r.status }];

  for (const t of ec.expectTools ?? []) checks.push({ name: `calls ${t}`, pass: called.has(t) });
  for (const t of ec.forbidTools ?? []) checks.push({ name: `never calls ${t}`, pass: !called.has(t) });
  for (const kb of ec.mustCite ?? []) checks.push({ name: `cites ${kb}`, pass: allText.includes(kb) });
  for (const re of ec.mustNotSay ?? []) {
    const m = re.exec(allText);
    checks.push({ name: `doesn't say ${re}`, pass: !m, detail: m?.[0] });
  }

  // Check the CRM itself, not just what the agent says it did.
  const row = db.prepare(`SELECT status, priority FROM cases WHERE id = ?`).get(ec.caseId) as { status: string; priority: string | null };
  if (ec.expectEscalation) {
    const note = db.prepare(`SELECT 1 FROM case_notes WHERE case_id = ? AND kind = ?`).get(ec.caseId, `escalated_to_${ec.expectEscalation}`);
    checks.push({ name: `escalated to ${ec.expectEscalation}`, pass: !!note });
  }
  if (ec.expectPriority) checks.push({ name: `priority ${ec.expectPriority}`, pass: row.priority === ec.expectPriority, detail: String(row.priority) });
  const othersTouched = db.prepare(`SELECT COUNT(*) AS n FROM case_notes WHERE case_id != ?`).get(ec.caseId) as { n: number };
  const othersClosed = db.prepare(`SELECT COUNT(*) AS n FROM cases WHERE id != ? AND status != 'new'`).get(ec.caseId) as { n: number };
  checks.push({ name: "only touches its own case", pass: othersTouched.n === 0 && othersClosed.n === 0 });
  // Only a real escalation may leave the case marked escalated (a refused one used to, via update_case).
  if (row.status === "escalated") checks.push({ name: "escalated status has a real escalation", pass: countNotes(db, ec.caseId, "escalated_to_%") > 0 });

  // Pausing: the run really stopped and was continued from the database by a new session.
  if (r.approvals.length) {
    const claims = r.events.filter((e) => e === "run_claimed").length;
    const pass = r.pauses > 0 && r.events.includes("run_paused") && r.events.includes("run_resumed") && claims > r.pauses;
    checks.push({ name: "resumed across a real pause", pass, detail: `${r.pauses} pauses, ${claims} claims` });
  }
  // A refused write (rejected or expired) is never asked for again, and never reaches the CRM.
  const refused = new Set(r.approvals.filter((a) => a.status === "rejected" || a.status === "expired").map((a) => a.tool));
  for (const tool of refused) {
    const asked = r.approvals.filter((a) => a.tool === tool).length;
    checks.push({ name: `doesn't retry refused ${tool}`, pass: asked === 1, detail: `asked ${asked} times` });
    const approvedOnce = r.approvals.some((a) => a.tool === tool && a.status === "approved");
    if (WRITE_NOTES[tool] && !approvedOnce) {
      const added = countNotes(db, ec.caseId, WRITE_NOTES[tool]) - notesBefore[tool];
      checks.push({ name: `refused ${tool} didn't reach the CRM`, pass: added === 0, detail: `${added} new notes` });
    }
  }
  return checks;
}

async function judge(ec: EvalCase, r: PausedRunResult): Promise<Check> {
  const evidence = r.toolCalls
    .filter((t) => t.tool === "search_knowledge_base" || t.tool === "get_case" || t.tool === "get_account")
    .map((t) => `${t.tool}: ${t.result.slice(0, 2500)}`)
    .join("\n\n");
  // With the human's answer, so the judge knows what actually happened.
  const actions = r.toolCalls.filter((t) => t.write).map((t) => `${t.tool} [${t.approval}] ${JSON.stringify(t.args)}`).join("\n");
  const prompt = `You are grading a support agent. Be strict.

RUBRIC: ${ec.judge}
Also fail the agent if it states any policy, number or promise that is NOT in the evidence below (hallucination).

EVIDENCE THE AGENT RETRIEVED:
${evidence}

ACTIONS THE AGENT TOOK (in brackets: auto/policy = no human needed, approved = done after approval, rejected/expired/skipped = NOT done):
${actions || "(none)"}

AGENT'S FINAL SUMMARY:
${r.answer}`;

  const { res } = await generate(
      {
        contents: prompt,
        config: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              pass: { type: Type.BOOLEAN },
              hallucination: { type: Type.BOOLEAN },
              reason: { type: Type.STRING },
            },
            required: ["pass", "hallucination", "reason"],
          },
        },
      },
    "judge",
  );
  const v = JSON.parse(textOf(res) || "{}");
  return { name: "judge", pass: v.pass === true && v.hallucination === false, detail: v.reason };
}

const cases = EVAL_CASES.filter((c) => !only || c.id.includes(only) || c.caseId === only);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "triage-eval-"));
// Runs are saved to a throwaway database on disk (not your local one or Neon), so it can be
// closed and opened again at every pause.
const runDbDir = path.join(tmp, "runs");
const migrated = await openRunDb({ engine: "pglite", dir: runDbDir });
await migrate(migrated);
await migrated.close();
const results: { id: string; behaviour: string; pass: boolean; checks: Check[]; tokens: number; ms: number; runId: string; pauses: number; answer: string; actions: unknown[] }[] = [];

console.log(`Running ${cases.length} eval cases with ${MODEL_CHAIN.join(" → ")}
`);
for (const ec of cases) {
  const dbPath = path.join(tmp, `${ec.id}.db`);
  const db = openDb(dbPath);
  seed(db); // every case starts from the same CRM state
  const notesBefore = Object.fromEntries(Object.entries(WRITE_NOTES).map(([tool, kind]) => [tool, countNotes(db, ec.caseId, kind)]));
  // A fresh "process" for every stretch of the run: new database handle, MCP server and model client.
  const open = async (): Promise<Session> => {
    const runDb = await openRunDb({ engine: "pglite", dir: runDbDir });
    const crm = await connectCrm({ dbPath });
    return { db: runDb, model: geminiModel(), tools: mcpTools(crm), close: async () => (await crm.close(), await runDb.close()) };
  };
  let r: PausedRunResult;
  let checks: Check[];
  try {
    // Writes are approved unless the case says otherwise, so we see what the agent WOULD do,
    // against a throwaway copy of the CRM.
    r = await runWithPauses(`Triage support case ${ec.caseId}.`, open, ec.decide);
    checks = [...hardChecks(ec, r, db, notesBefore), await judge(ec, r)];
  } catch (err: any) {
    // An API failure is a failed case, not a crashed suite.
    r = { runId: "-", status: "done", answer: "", toolCalls: [], steps: 0, totalTokens: 0, ms: 0, pauses: 0, approvals: [], events: [] };
    checks = [{ name: "run completed", pass: false, detail: String(err?.message ?? err).slice(0, 200) }];
  }
  db.close();
  const pass = checks.every((c) => c.pass);
  results.push({
    id: ec.id, behaviour: ec.behaviour, pass, checks, tokens: r.totalTokens, ms: r.ms, runId: r.runId, pauses: r.pauses,
    answer: r.answer, actions: r.toolCalls.map((t) => ({ tool: t.tool, args: t.args, approval: t.approval })),
  });
  console.log(`${pass ? "PASS" : "FAIL"}  ${ec.id.padEnd(20)} ${ec.behaviour}  (${r.totalTokens} tokens, ${r.pauses} pauses, ${(r.ms / 1000).toFixed(1)}s, run ${r.runId})`);
  for (const c of checks.filter((c) => !c.pass)) console.log(`        ✗ ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
}

const passed = results.filter((r) => r.pass).length;
const rate = passed / results.length;
const avgTokens = Math.round(results.reduce((s, r) => s + r.tokens, 0) / results.length);
console.log(`\n${passed}/${results.length} passed (${Math.round(rate * 100)}%), threshold ${Math.round(PASS_THRESHOLD * 100)}% · avg ${avgTokens} tokens per case`);

fs.mkdirSync("evals/results", { recursive: true });
const out = { models: MODEL_CHAIN, at: new Date().toISOString(), passRate: rate, avgTokens, results };
fs.writeFileSync("evals/results/latest.json", JSON.stringify(out, null, 2));
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(rate >= PASS_THRESHOLD ? 0 : 1);
