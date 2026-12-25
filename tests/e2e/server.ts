// The real API and the built web app on a port, with the fake model and tools: what the Playwright test
// drives (npm run e2e). Like src/server/main.ts, minus Gemini, MCP and the worker loop, and with a database
// in memory, so it needs no API key and leaves nothing behind.
import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import type { ModelClient } from "../../src/agent/model.js";
import { openDb } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { localScheduler } from "../../src/runs/schedule.js";
import { createApp } from "../../src/server/app.js";
import { createEventHub } from "../../src/server/events.js";
import { fakeModel, fakeTools, type ScriptedTurn } from "../fakes.js";

/** One triage: look things up, then set the priority and draft a reply (which needs a person), then report. */
export const TRIAGE: ScriptedTurn[] = [
  { calls: [{ name: "get_case", args: { case_id: "CASE-1004" } }, { name: "search_knowledge_base", args: { query: "QuickBooks sync error QB-401" } }] },
  {
    calls: [
      { name: "update_case", args: { case_id: "CASE-1004", priority: "P2" } },
      { name: "send_reply", args: { case_id: "CASE-1004", body: "Reconnect QuickBooks under Settings → Integrations; that clears QB-401 (KB-003)." } },
    ],
  },
  { text: "Set **CASE-1004** to P2 and sent the documented fix for QB-401 (KB-003)." },
];

/**
 * The fake model, but every run gets the whole script: the turn is picked by how many model turns the
 * conversation already has, not by a counter, so any number of runs (and test retries) work.
 */
function scriptedPerRun(script: ScriptedTurn[]): ModelClient {
  const base = fakeModel(script);
  return {
    ...base,
    async generate(req) {
      const turn = (req.contents as { role?: string }[]).filter((c) => c.role === "model").length;
      const { text = "", calls: planned = [], tokens = 100 } = script[turn] ?? { text: "(script ended)" };
      const calls = planned.map((c, k) => ({ id: `call_${turn + 1}_${k}`, name: c.name, args: c.args ?? {} }));
      return { content: { role: "model", text, calls }, text, calls, usage: { inputTokens: 0, outputTokens: 0, totalTokens: tokens }, model: "fake" };
    },
  };
}

const tools = fakeTools({
  get_case: () => JSON.stringify({ id: "CASE-1004", subject: "QuickBooks sync fails with QB-401", account: "Brightline Studio", plan: "Growth" }),
  search_knowledge_base: () => JSON.stringify([{ source: "KB-003", title: "Fixing QuickBooks sync errors", score: 0.82 }]),
});
const deps = { model: scriptedPerRun(TRIAGE), tools };

const port = Number(process.env.PORT ?? 8799);
const webDir = "dist/web";
if (!existsSync(`${webDir}/index.html`)) throw new Error("No built web app in dist/web: run npm run build first (npm run e2e does).");

const db = await openDb({ engine: "pglite" }); // in memory
await migrate(db);
const scheduler = localScheduler(db, deps);
const app = createApp({ db, deps, schedule: scheduler.scheduleAdvance, events: createEventHub(db), webDir });
serve({ fetch: app.fetch, port }, (info) => console.log(`[e2e] listening on http://localhost:${info.port}`));
