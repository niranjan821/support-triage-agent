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
import { listApprovals } from "../src/runs/approvals.js";
import { localScheduler } from "../src/runs/schedule.js";
import { getApprovalExpiry } from "../src/runs/settings.js";
import { getRun } from "../src/runs/store.js";
import { createApp, type App, type ServerContext } from "../src/server/app.js";
import { createEventHub } from "../src/server/events.js";
import { fakeModel, fakeTools, type ScriptedTurn } from "./fakes.js";

/** Two reads, then a low-risk write and a reply that needs a human, then a summary. */
const TRIAGE: ScriptedTurn[] = [
  { calls: [{ name: "get_case" }, { name: "search_knowledge_base" }] },
  { calls: [{ name: "update_case", args: { priority: "P2" } }, { name: "send_reply", args: { body: "Try reconnecting." } }] },
  { text: "Priority P2. Reply sent." },
];

let db: Db;
let app: App;
let scheduled: string[];
/** The app with the fakes, and a schedule that only records (tests that need runs to move use a real scheduler). */
const appWith = (extra: Partial<ServerContext> = {}) =>
  createApp({
    db,
    deps: { model: fakeModel(TRIAGE), tools: fakeTools() },
    schedule: (id) => void scheduled.push(id),
    events: createEventHub(db),
    ...extra,
  });
beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
  scheduled = [];
  app = appWith();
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
    const broken = appWith({ db: { ...db, query: () => Promise.reject(new Error("connection refused at 10.0.0.5")) } as Db });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await broken.request("/api/runs");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
    expect(spy).toHaveBeenCalled(); // logged on the server instead
    spy.mockRestore();
  });
});

const send = async (method: string, path: string, json?: unknown, raw?: string) => {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: raw ?? (json === undefined ? undefined : JSON.stringify(json)),
  });
  return { status: res.status, body: await res.json() };
};

describe("starting a run", () => {
  it("saves it, schedules it and returns 202 at once", async () => {
    const { status, body } = await send("POST", "/api/runs", { task: "  Triage support case CASE-1004.  " });
    expect(status).toBe(202);
    expect(body.run).toMatchObject({ task: "Triage support case CASE-1004.", status: "queued", mode: "full", step: 0 });
    expect(scheduled).toEqual([body.run.id]);
    expect((await getRun(db, body.run.id))!.toolsOffered).toContain("send_reply");
  });

  it("readonly: write tools aren't offered", async () => {
    const { body } = await send("POST", "/api/runs", { task: "Which cases are open?", readonly: true });
    expect(body.run.mode).toBe("readonly");
    expect((await getRun(db, body.run.id))!.toolsOffered).not.toContain("send_reply");
  });

  it("rejects an empty or missing task, and a body that isn't JSON", async () => {
    expect(await send("POST", "/api/runs", { task: "   " })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^task:/) } });
    expect(await send("POST", "/api/runs", {})).toMatchObject({ status: 400 });
    expect(await send("POST", "/api/runs", undefined, "not json")).toEqual({ status: 400, body: { error: "body: expected JSON" } });
    expect(scheduled).toEqual([]);
  });
});

describe("deciding", () => {
  const approvalOf = async (runId: string) => (await listApprovals(db, { runId }))[0];

  it("approve: recorded with who decided, and the resumed run is scheduled", async () => {
    const run = await pausedRun();
    const a = await approvalOf(run.id);
    const { status, body } = await send("POST", `/api/approvals/${a.id}/decide`, { decision: "approved", by: "alice" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ runResumed: true, waitingFor: [], approval: { id: a.id, status: "approved", decidedBy: "alice" } });
    expect(scheduled).toEqual([run.id]);
  });

  it("reject with a reason", async () => {
    const run = await pausedRun();
    const a = await approvalOf(run.id);
    const { body } = await send("POST", `/api/approvals/${a.id}/decide`, { decision: "rejected", reason: "Wrong tone", by: "bob" });
    expect(body.approval).toMatchObject({ status: "rejected", reason: "Wrong tone", decidedBy: "bob" });
  });

  it("one of two in a turn: not resumed yet, and says what it's still waiting for", async () => {
    const model = fakeModel([{ calls: [{ name: "send_reply", args: { body: "hi" } }, { name: "escalate_case", args: { team: "billing" } }] }, { text: "done" }]);
    const tools = fakeTools();
    const run = await startRun(db, "Triage support case CASE-1001.", { model, tools });
    await advanceRun(db, run.id, { model, tools });
    const [reply, escalate] = await listApprovals(db, { runId: run.id });

    const { body } = await send("POST", `/api/approvals/${reply.id}/decide`, { decision: "approved", by: "alice" });
    expect(body).toMatchObject({ runResumed: false, waitingFor: [escalate.id] });
    expect(scheduled).toEqual([]);
  });

  it("already decided is a 409 that says by whom; unknown is a 404", async () => {
    const run = await pausedRun();
    const a = await approvalOf(run.id);
    await send("POST", `/api/approvals/${a.id}/decide`, { decision: "approved", by: "alice" });
    const again = await send("POST", `/api/approvals/${a.id}/decide`, { decision: "rejected", by: "bob" });
    expect(again).toMatchObject({ status: 409, body: { error: `${a.id} was already approved by alice` } });
    expect(await send("POST", "/api/approvals/apr_nope/decide", { decision: "approved", by: "alice" })).toMatchObject({ status: 404 });
  });

  it("too late is a 410, and the run it expired is scheduled to carry on without it", async () => {
    const run = await pausedRun();
    const a = await approvalOf(run.id);
    await db.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [a.id]);
    const { status, body } = await send("POST", `/api/approvals/${a.id}/decide`, { decision: "approved", by: "alice" });
    expect(status).toBe(410);
    expect(body.approval.status).toBe("expired");
    expect(scheduled).toEqual([run.id]);
  });

  it("needs a decision and a name", async () => {
    const run = await pausedRun();
    const a = await approvalOf(run.id);
    expect(await send("POST", `/api/approvals/${a.id}/decide`, { decision: "maybe", by: "alice" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^decision:/) } });
    expect(await send("POST", `/api/approvals/${a.id}/decide`, { decision: "approved" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^by:/) } });
    expect((await approvalOf(run.id)).status).toBe("pending");
  });
});

describe("settings", () => {
  it("reads and changes the approval expiry, within 1 minute to 7 days", async () => {
    expect(await send("GET", "/api/settings/approval-expiry")).toEqual({ status: 200, body: { seconds: 86400 } });
    expect(await send("PUT", "/api/settings/approval-expiry", { seconds: 120 })).toEqual({ status: 200, body: { seconds: 120 } });
    expect(await getApprovalExpiry(db)).toBe(120);
    expect(await send("PUT", "/api/settings/approval-expiry", { seconds: 5 })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^seconds: Approval expiry must be/) } });
    expect(await send("PUT", "/api/settings/approval-expiry", { seconds: "2m" })).toMatchObject({ status: 400 });
    expect(await getApprovalExpiry(db)).toBe(120);
  });
});

describe("end to end through the API, with a real scheduler", () => {
  it("start → pauses for the reply → approve → done", async () => {
    const deps = { model: fakeModel(TRIAGE), tools: fakeTools() };
    const scheduler = localScheduler(db, deps);
    app = appWith({ deps, schedule: scheduler.scheduleAdvance });

    const { body: started } = await send("POST", "/api/runs", { task: "Triage support case CASE-1004." });
    await scheduler.idle();
    const { body: paused } = await get(`/api/runs/${started.run.id}`);
    expect(paused.status).toBe("awaiting_approval");

    const [approval] = (await get("/api/approvals")).body.approvals;
    await send("POST", `/api/approvals/${approval.id}/decide`, { decision: "approved", by: "alice" });
    await scheduler.idle();

    const { body: done } = await get(`/api/runs/${started.run.id}`);
    expect(done).toMatchObject({ status: "done", answer: "Priority P2. Reply sent." });
    expect(deps.tools.log.map((c) => c.name)).toEqual(["get_case", "search_knowledge_base", "update_case", "send_reply"]);
  });
});

describe("the built web app", () => {
  it("sends the app's files, index.html for any other page, and keeps /api paths as JSON", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "triage-web-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
    writeFileSync(join(dir, "assets", "app-3f9a.js"), "console.log(1)");
    app = appWith({ webDir: dir });

    const page = await app.request("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>app</title>");
    expect(page.headers.get("cache-control")).toBe("no-cache");

    const asset = await app.request("/assets/app-3f9a.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    const deepLink = await app.request("/runs/run_A");
    expect(await deepLink.text()).toContain("<title>app</title>");

    const unknownApi = await app.request("/api/nope");
    expect(unknownApi.status).toBe(404);
    expect(await unknownApi.json()).toEqual({ error: "Not found" });
    expect((await app.request("/api/health")).status).toBe(200);
  });
});
