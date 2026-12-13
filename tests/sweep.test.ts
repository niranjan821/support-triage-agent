import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { startRun } from "../src/agent/agent.js";
import { advanceRun, type ToolCallRecord } from "../src/runs/advance.js";
import { decide, expireApprovals, listApprovals } from "../src/runs/approvals.js";
import { localScheduler } from "../src/runs/schedule.js";
import { getApprovalExpiry, setApprovalExpiry } from "../src/runs/settings.js";
import { claimLease, getRun, listEvents } from "../src/runs/store.js";
import { sweep } from "../src/runs/sweep.js";
import { fakeModel, fakeTools, type ScriptedTurn } from "./fakes.js";

let db: Db;
beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
});
afterEach(async () => {
  await db.close();
});

/** Two reads, then a low-risk write and a reply that needs a human, then a summary. */
const TRIAGE: ScriptedTurn[] = [
  { calls: [{ name: "get_case" }, { name: "search_knowledge_base" }] },
  { calls: [{ name: "update_case", args: { priority: "P2" } }, { name: "send_reply", args: { body: "Try reconnecting." } }] },
  { text: "Priority P2. The reply wasn't sent." },
];
const TWO_WRITES: ScriptedTurn[] = [
  { calls: [{ name: "send_reply", args: { body: "We're on it." } }, { name: "escalate_case", args: { team: "billing" } }] },
  { text: "done" },
];

const start = (model = fakeModel(TRIAGE), tools = fakeTools()) => startRun(db, "Triage support case CASE-1004.", { model, tools });
const deps = (model = fakeModel(TRIAGE), tools = fakeTools()) => ({ model, tools });
const expireLease = (runId: string) => db.query("update runs set lease_until = now() - interval '1 second' where id = $1", [runId]);
const overdue = (runId: string) => db.query("update approvals set expires_at = now() - interval '1 second' where run_id = $1 and status = 'pending'", [runId]);
/** A model whose API is down: every call fails after its retries. */
const brokenModel = () => {
  const m = fakeModel([]);
  return Object.assign(m, { generate: async () => (m.calls++, Promise.reject(new Error("Gemini 503: unavailable"))) });
};

describe("approval expiry", () => {
  it("an unanswered approval expires: the run resumes, the write doesn't happen, and the model is told", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const run = await start(model, tools);
    await advanceRun(db, run.id, deps(model, tools));
    expect(await expireApprovals(db)).toEqual({ expired: 0, resumedRunIds: [] }); // still has time

    await overdue(run.id);
    expect(await expireApprovals(db)).toEqual({ expired: 1, resumedRunIds: [run.id] });
    expect((await listApprovals(db, { runId: run.id }))[0].status).toBe("expired");
    expect((await getRun(db, run.id))!.status).toBe("running");

    const done = await advanceRun(db, run.id, deps(model, tools));
    expect(done!.status).toBe("done");
    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
    expect((done!.toolCalls as ToolCallRecord[]).find((c) => c.tool === "send_reply")!.approval).toBe("expired");
    expect(JSON.stringify(model.seen[2])).toContain("the approval expired");
    const types = (await listEvents(db, run.id)).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["approval_expired", "run_resumed"]));
  });

  it("expiry halfway through a set: decided approvals keep their decision, the rest expire", async () => {
    const model = fakeModel(TWO_WRITES);
    const tools = fakeTools();
    const run = await start(model, tools);
    await advanceRun(db, run.id, deps(model, tools));
    const [reply] = await listApprovals(db, { runId: run.id });
    await decide(db, reply.id, "approved", { by: "alice" });

    await overdue(run.id);
    expect(await expireApprovals(db)).toEqual({ expired: 1, resumedRunIds: [run.id] });
    const done = await advanceRun(db, run.id, deps(model, tools));
    expect((done!.toolCalls as ToolCallRecord[]).map((c) => [c.tool, c.approval])).toEqual([
      ["send_reply", "approved"],
      ["escalate_case", "expired"],
    ]);
    expect(tools.log.map((c) => c.name)).toEqual(["send_reply"]);
  });
});

describe("the sweep", () => {
  it("schedules exactly the runs nobody is advancing", async () => {
    const crashed = await start(); //                        claimed, then the runner died
    await claimLease(db, crashed.id, "X");
    await expireLease(crashed.id);
    const neverStarted = await start(); //                   queued, trigger lost
    const busy = await start(); //                           a runner holds a live lease
    await claimLease(db, busy.id, "Y");
    const waiting = await start(); //                        paused, approval has time left
    await advanceRun(db, waiting.id, deps());
    const approvedNotAdvanced = await start(); //            decided, but the resume trigger was lost
    await advanceRun(db, approvedNotAdvanced.id, deps());
    await decide(db, (await listApprovals(db, { runId: approvedNotAdvanced.id }))[0].id, "approved", { by: "alice" });
    const finished = await start(fakeModel([{ text: "done" }]));
    await advanceRun(db, finished.id, deps(fakeModel([{ text: "done" }])));

    const scheduled: string[] = [];
    const result = await sweep(db, (id) => scheduled.push(id));
    expect(scheduled.sort()).toEqual([crashed.id, neverStarted.id, approvedNotAdvanced.id].sort());
    expect(result).toMatchObject({ expiredApprovals: 0, gaveUp: [] });
  });

  it("an expired approval is picked up and the run finished, with nothing else running", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const run = await start(model, tools);
    await advanceRun(db, run.id, deps(model, tools));
    await overdue(run.id);

    const scheduler = localScheduler(db, deps(model, tools));
    expect(await sweep(db, scheduler.scheduleAdvance)).toMatchObject({ expiredApprovals: 1, scheduled: [run.id] });
    await scheduler.idle();
    expect((await getRun(db, run.id))!.status).toBe("done");
  });
});

describe("retry limit", () => {
  it("a run that keeps failing is retried, then given up after 3 attempts with its last error", async () => {
    const model = brokenModel();
    const run = await start(model);
    const scheduler = localScheduler(db, deps(model), () => {});

    await expect(advanceRun(db, run.id, deps(model))).rejects.toThrow("Gemini 503");
    const afterOne = (await getRun(db, run.id))!;
    expect(afterOne).toMatchObject({ status: "running", attempts: 1, lastError: "Gemini 503: unavailable", leaseOwner: null }); // released at once

    for (let i = 0; i < 2; i++) {
      await sweep(db, scheduler.scheduleAdvance); // retries straight away: the lease was released
      await scheduler.idle();
    }
    expect(model.calls).toBe(3);
    expect(await claimLease(db, run.id, "Z")).toBeNull(); // out of attempts: nobody may claim it

    const result = await sweep(db, scheduler.scheduleAdvance);
    expect(result).toMatchObject({ gaveUp: [run.id], scheduled: [] });
    expect(model.calls).toBe(3); // no 4th attempt
    const ended = (await getRun(db, run.id))!;
    expect(ended).toMatchObject({ status: "failed", error: "Gave up after 3 attempts: Gemini 503: unavailable" });
    const events = await listEvents(db, run.id);
    expect(events.some((e) => e.type === "guardrail" && e.data.rule === "retry_limit")).toBe(true);
    expect(events.at(-1)!.type).toBe("run_end");
  });

  it("a runner that died without a word is given up with that said", async () => {
    const run = await start();
    for (let i = 0; i < 3; i++) {
      await claimLease(db, run.id, `dead-${i}`);
      await expireLease(run.id);
    }
    expect((await sweep(db, () => {})).gaveUp).toEqual([run.id]);
    expect((await getRun(db, run.id))!.error).toBe("Gave up after 3 attempts: the runner stopped without reporting an error");
  });

  it("a pause resets the count: normal resumes never use up attempts", async () => {
    const run = await start();
    await claimLease(db, run.id, "dead");
    await expireLease(run.id); // one failed attempt
    const paused = await advanceRun(db, run.id, deps());
    expect(paused).toMatchObject({ status: "awaiting_approval", attempts: 0 });
  });

  it("the sweep leaves a running run alone while its lease is live, even out of attempts", async () => {
    const run = await start();
    await db.query("update runs set attempts = 2 where id = $1", [run.id]);
    await claimLease(db, run.id, "last-try"); // attempt 3, still running
    expect(await sweep(db, () => {})).toMatchObject({ gaveUp: [], scheduled: [] });
    expect((await getRun(db, run.id))!.status).toBe("running");
  });
});

describe("settings", () => {
  it("approval expiry: 24h by default, settable from 1 minute to 7 days", async () => {
    expect(await getApprovalExpiry(db)).toBe(86400);
    await setApprovalExpiry(db, 120);
    expect(await getApprovalExpiry(db)).toBe(120);
    for (const bad of [30, 8 * 86400, 90.5]) await expect(setApprovalExpiry(db, bad)).rejects.toThrow(RangeError);
    expect(await getApprovalExpiry(db)).toBe(120);
  });

  it("existing approvals keep their deadline when the setting changes", async () => {
    const run = await start();
    await advanceRun(db, run.id, deps());
    const before = (await listApprovals(db, { runId: run.id }))[0].expiresAt;
    await setApprovalExpiry(db, 60);
    expect((await listApprovals(db, { runId: run.id }))[0].expiresAt).toEqual(before);
  });
});
