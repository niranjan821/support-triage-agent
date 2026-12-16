import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { startRun } from "../src/agent/agent.js";
import { advanceRun } from "../src/runs/advance.js";
import { createApp, type App } from "../src/server/app.js";
import { fakeModel, fakeTools, type ScriptedTurn } from "./fakes.js";

/** Two reads, then a low-risk write and a reply that needs a human, then a summary. */
const TRIAGE: ScriptedTurn[] = [
  { calls: [{ name: "get_case" }, { name: "search_knowledge_base" }] },
  { calls: [{ name: "update_case", args: { priority: "P2" } }, { name: "send_reply", args: { body: "Try reconnecting." } }] },
  { text: "Priority P2. Reply sent." },
];

let db: Db;
let app: App;
beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
  app = createApp({ db });
});
afterEach(async () => {
  await db.close();
});

const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: await res.json() };
};

/** A run that has paused for the reply's approval. */
async function pausedRun(task = "Triage support case CASE-1004.") {
  const model = fakeModel(TRIAGE);
  const tools = fakeTools();
  const run = await startRun(db, task, { model, tools });
  await advanceRun(db, run.id, { model, tools });
  return run;
}

describe("read API", () => {
  it("health", async () => {
    expect(await get("/api/health")).toEqual({ status: 200, body: { ok: true } });
  });

  it("lists runs newest first, without the model conversation or the prompt", async () => {
    const first = await pausedRun("Triage support case CASE-1001.");
    const second = await pausedRun("Triage support case CASE-1002.");
    const { status, body } = await get("/api/runs");

    expect(status).toBe(200);
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual([second.id, first.id]);
    expect(body.runs[0]).toMatchObject({ task: "Triage support case CASE-1002.", status: "awaiting_approval", step: 2, mode: "full" });
    for (const hidden of ["contents", "pendingTurn", "systemPrompt"]) expect(body.runs[0]).not.toHaveProperty(hidden);
  });

  it("filters runs by status and limits them", async () => {
    await pausedRun();
    await pausedRun();
    expect((await get("/api/runs?status=awaiting_approval&limit=1")).body.runs).toHaveLength(1);
    expect((await get("/api/runs?status=done")).body.runs).toEqual([]);
  });

  it("rejects a bad status or limit with a 400 that says which", async () => {
    expect(await get("/api/runs?status=nope")).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^status:/) } });
    expect(await get("/api/runs?limit=0")).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^limit:/) } });
    expect(await get("/api/runs?limit=abc")).toMatchObject({ status: 400 });
    expect(await get("/api/approvals?status=maybe")).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^status:/) } });
  });

  it("one run: its approvals, its timeline with event ids, and its tool calls", async () => {
    const run = await pausedRun();
    const { status, body } = await get(`/api/runs/${run.id}`);

    expect(status).toBe(200);
    expect(body).toMatchObject({ id: run.id, status: "awaiting_approval", promptVersion: run.promptVersion });
    expect(body).not.toHaveProperty("contents");
    expect(body).not.toHaveProperty("systemPrompt");
    expect(body.approvals).toEqual([expect.objectContaining({ tool: "send_reply", status: "pending", args: { body: "Try reconnecting." } })]);
    expect(body.toolCalls.map((t: { tool: string }) => t.tool)).toEqual(["get_case", "search_knowledge_base"]);

    const types = body.events.map((e: { type: string }) => e.type);
    expect(types[0]).toBe("run_start");
    expect(types).toEqual(expect.arrayContaining(["writes_held", "approval_requested", "run_paused"]));
    const ids = body.events.map((e: { id: number }) => e.id);
    expect(ids.every((id: unknown) => typeof id === "number")).toBe(true);
    expect(ids).toEqual([...ids].sort((a, b) => a - b)); // in order, for the live stream to carry on from
  });

  it("an unknown run, or an unknown path, is a JSON 404", async () => {
    expect(await get("/api/runs/run_nope")).toEqual({ status: 404, body: { error: "No run run_nope" } });
    expect(await get("/api/nothing-here")).toEqual({ status: 404, body: { error: "Not found" } });
  });

  it("approvals: pending by default, and one past its deadline is expired first, never shown as waiting", async () => {
    const late = await pausedRun("Triage support case CASE-1001.");
    const fresh = await pausedRun("Triage support case CASE-1002.");
    await db.query("update approvals set expires_at = now() - interval '1 second' where run_id = $1", [late.id]);

    const pending = (await get("/api/approvals")).body.approvals;
    expect(pending.map((a: { runId: string }) => a.runId)).toEqual([fresh.id]);
    const expired = (await get("/api/approvals?status=expired")).body.approvals;
    expect(expired).toEqual([expect.objectContaining({ runId: late.id, status: "expired" })]);
  });

  it("the run page expires its own overdue approvals too", async () => {
    const run = await pausedRun();
    await db.query("update approvals set expires_at = now() - interval '1 second' where run_id = $1", [run.id]);
    const { body } = await get(`/api/runs/${run.id}`);
    expect(body.approvals[0].status).toBe("expired");
  });

  it("an unexpected error is a 500 without details", async () => {
    const broken = createApp({ db: { ...db, query: () => Promise.reject(new Error("connection refused at 10.0.0.5")) } as Db });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await broken.request("/api/runs");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
    expect(spy).toHaveBeenCalled(); // logged on the server instead
    spy.mockRestore();
  });
});
