import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { driveRun, READONLY_NOTE, runAgent, startRun, SYSTEM_PROMPT, type Approver } from "../src/agent/agent.js";
import { advanceRun, idempotencyKey, MODEL_TEXT_LIMIT, type AdvanceDeps, type PendingTurn, type ToolCallRecord } from "../src/runs/advance.js";
import { IDEMPOTENT_TOOL } from "../src/mcp/meta.js";
import { decide, expireApprovals, listApprovals } from "../src/runs/approvals.js";
import { claimLease, getRun, listEvents, promptVersion } from "../src/runs/store.js";
import type { Mode } from "../src/policy.js";
import { crashOnce, FAKE_TOOL_SPECS, fakeModel, fakeTools, sleep, type ScriptedTurn } from "./fakes.js";

let db: Db;
beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
});
afterEach(async () => {
  await db.close();
});

const yes: Approver = async () => true;
const expireLease = (runId: string) => db.query("update runs set lease_until = now() - interval '1 second' where id = $1", [runId]);

/** A typical triage: two reads, then a low-risk write and a customer reply, then a summary. */
const TRIAGE: ScriptedTurn[] = [
  { text: "Looking up the case.", calls: [{ name: "get_case", args: { case_id: "CASE-1004" } }, { name: "search_knowledge_base", args: { query: "QuickBooks sync" } }] },
  { calls: [{ name: "update_case", args: { case_id: "CASE-1004", priority: "P2" } }, { name: "send_reply", args: { case_id: "CASE-1004", body: "Try reconnecting." } }] },
  { text: "Priority P2. Replied with the QB-401 fix. Sources: [KB-003]" },
];

async function start(model: ReturnType<typeof fakeModel>, tools: ReturnType<typeof fakeTools>, mode: Mode = "full") {
  return startRun(db, "Triage support case CASE-1004.", { model, tools, mode });
}
const deps = (model: ReturnType<typeof fakeModel>, tools: ReturnType<typeof fakeTools>, extra: Partial<AdvanceDeps> = {}): AdvanceDeps => ({
  model,
  tools,
  ...extra,
});
/** Advance until done, answering every pause with `approve` (via decide(), like the CLI). */
const drive = (runId: string, model: ReturnType<typeof fakeModel>, tools: ReturnType<typeof fakeTools>, approve: Approver = yes, extra: Partial<AdvanceDeps> = {}) =>
  driveRun(db, runId, deps(model, tools, extra), approve);
const pendingTurnOf = async (runId: string) => (await getRun(db, runId))!.pendingTurn as PendingTurn;

describe("a run from start to finish", () => {
  it("does the same work as the old loop, and saves it", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const asked: string[] = [];
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools, async (c) => (asked.push(c.tool), true));

    expect(done).toMatchObject({ status: "done", step: 3, totalTokens: 300, pendingTurn: null, leaseOwner: null });
    expect(done!.answer).toContain("[KB-003]");
    expect(tools.log.map((c) => c.name)).toEqual(["get_case", "search_knowledge_base", "update_case", "send_reply"]);
    expect((done!.toolCalls as ToolCallRecord[]).map((c) => [c.tool, c.approval])).toEqual([
      ["get_case", "auto"],
      ["search_knowledge_base", "auto"],
      ["update_case", "policy"], // low-risk write, no human
      ["send_reply", "approved"], // customer-facing: a human said yes
    ]);
    expect(asked).toEqual(["send_reply"]);
    expect(done!.contents).toHaveLength(6); // task, then (model turn, tool results) × 2, then the answer

    const types = (await listEvents(db, run.id)).map((e) => e.type);
    expect(types.filter((t) => t === "model_call")).toHaveLength(3);
    expect(types.filter((t) => t === "tool_call")).toHaveLength(4);
    expect(types).toEqual(expect.arrayContaining(["approval_requested", "run_paused", "approval_decided", "run_resumed"]));
    expect(types[0]).toBe("run_start");
    expect(types.at(-1)).toBe("run_end");

    // What the model said each turn, for the live view: nothing on a turn that only called tools.
    const said = (await listEvents(db, run.id)).filter((e) => e.type === "model_call").map((e) => e.data.text);
    expect(said).toEqual(["Looking up the case.", undefined, "Priority P2. Replied with the QB-401 fix. Sources: [KB-003]"]);
  });

  it("a rejected write doesn't run, and the model is told", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools, async () => false);

    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
    const reply = (done!.toolCalls as ToolCallRecord[]).find((c) => c.tool === "send_reply")!;
    expect(reply.approval).toBe("rejected");
    expect(JSON.stringify(model.seen[2])).toContain("Rejected by approver: (no reason given)");
  });

  it("runAgent still returns the same result shape (CLI and evals unchanged)", async () => {
    const r = await runAgent("Triage support case CASE-1004.", { db, model: fakeModel(TRIAGE), tools: fakeTools(), approve: yes });
    expect(r).toMatchObject({ status: "done", steps: 3, totalTokens: 300 });
    expect(r.runId).toMatch(/^run_/);
    expect(r.toolCalls).toHaveLength(4);
  });
});

describe("pausing for a human", () => {
  /** Two writes that both need a human, in one model turn. */
  const TWO_WRITES: ScriptedTurn[] = [
    { calls: [{ name: "send_reply", args: { body: "We're on it." } }, { name: "escalate_case", args: { team: "Billing" } }] },
    { text: "Replied; escalation was rejected." },
  ];

  it("runs what it can, then pauses: lease released, approvals saved, nothing held in memory", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const run = await start(model, tools);
    const paused = await advanceRun(db, run.id, deps(model, tools));

    expect(paused).toMatchObject({ status: "awaiting_approval", step: 2, leaseOwner: null, leaseUntil: null });
    expect(tools.log.map((c) => c.name)).toEqual(["get_case", "search_knowledge_base"]); // reads ran; both writes wait
    expect((await pendingTurnOf(run.id)).calls.map((c) => [c.name, c.state])).toEqual([
      ["update_case", "held"], // low-risk, but in the same turn as the reply: held for the decision
      ["send_reply", "awaiting"],
    ]);
    const [approval, ...more] = await listApprovals(db, { runId: run.id });
    expect(more).toEqual([]);
    expect(approval).toMatchObject({ status: "pending", step: 2, callIndex: 1, tool: "send_reply", args: { case_id: "CASE-1004", body: "Try reconnecting." } });
    expect(approval.expiresAt.getTime() - approval.createdAt.getTime()).toBe(86400_000); // default 24h
    expect(await claimLease(db, run.id, "B")).toBeNull(); // nobody can advance it before the decision

    // Resume with a brand-new model and tools: everything needed came from the database.
    expect(await decide(db, approval.id, "approved", { by: "alice" })).toMatchObject({ ok: true, runResumed: true });
    const model2 = fakeModel([TRIAGE[2]]);
    const tools2 = fakeTools();
    const done = await advanceRun(db, run.id, deps(model2, tools2));
    expect(done).toMatchObject({ status: "done", step: 3 });
    expect(tools2.log.map((c) => c.name)).toEqual(["update_case", "send_reply"]); // the turn's writes, in the model's order
    expect(model2.calls).toBe(1);
    expect(JSON.stringify(model2.seen[0].at(-1))).toContain("send_reply ok"); // both results of the turn, sent together
  });

  it("one approval set per turn: the run resumes only after the last decision, and each answer reaches the model", async () => {
    const model = fakeModel(TWO_WRITES);
    const tools = fakeTools();
    const run = await start(model, tools);
    await advanceRun(db, run.id, deps(model, tools));
    const [reply, escalate] = await listApprovals(db, { runId: run.id });
    expect(reply.expiresAt).toEqual(escalate.expiresAt); // one set, one deadline

    expect(await decide(db, reply.id, "approved", { by: "alice" })).toMatchObject({ ok: true, runResumed: false });
    expect((await getRun(db, run.id))!.status).toBe("awaiting_approval"); // still waiting on the second
    expect(await decide(db, escalate.id, "rejected", { by: "alice", reason: "Wrong team, this is a product question" })).toMatchObject({ runResumed: true });

    const done = await advanceRun(db, run.id, deps(model, tools));
    expect(done!.status).toBe("done");
    expect(tools.log.map((c) => c.name)).toEqual(["send_reply"]);
    expect((done!.toolCalls as ToolCallRecord[]).map((c) => [c.tool, c.approval])).toEqual([
      ["send_reply", "approved"],
      ["escalate_case", "rejected"],
    ]);
    expect(JSON.stringify(model.seen[1])).toContain("Rejected by approver: Wrong team, this is a product question");
  });

  it("two approvers click at once: the first decision wins, the second is refused", async () => {
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    await advanceRun(db, run.id, deps(model, fakeTools()));
    const [approval] = await listApprovals(db, { runId: run.id });

    expect(await decide(db, approval.id, "approved", { by: "alice" })).toMatchObject({ ok: true });
    expect(await decide(db, approval.id, "rejected", { by: "bob" })).toMatchObject({ ok: false, reason: "already_decided" });
    expect((await listApprovals(db, { runId: run.id }))[0]).toMatchObject({ status: "approved", decidedBy: "alice" });
  });

  it("an expired approval can't be decided, and the run stays paused", async () => {
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    await advanceRun(db, run.id, deps(model, fakeTools()));
    const [approval] = await listApprovals(db, { runId: run.id });
    await db.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [approval.id]);

    expect(await decide(db, approval.id, "approved", { by: "alice" })).toMatchObject({ ok: false, reason: "expired" });
    expect((await getRun(db, run.id))!.status).toBe("awaiting_approval");
    expect(await decide(db, "apr_nope", "approved", { by: "alice" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("new approvals use the expiry setting at the time they're created", async () => {
    await db.query("update settings set value = '120' where key = 'approval_expiry_seconds'");
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    await advanceRun(db, run.id, deps(model, fakeTools()));
    const [approval] = await listApprovals(db, { runId: run.id });
    expect(approval.expiresAt.getTime() - approval.createdAt.getTime()).toBe(120_000);
  });

  it("runAgent without an approver returns as soon as the run pauses", async () => {
    const r = await runAgent("Triage support case CASE-1004.", { db, model: fakeModel(TRIAGE), tools: fakeTools() });
    expect(r.status).toBe("awaiting_approval");
    expect(await listApprovals(db, { runId: r.runId, status: "pending" })).toHaveLength(1);
  });
});

describe("low-risk writes wait for their turn's decision", () => {
  /** The approval-expires eval case: a status change and the escalation it belongs to, in one turn. */
  const ESCALATE: ScriptedTurn[] = [
    { calls: [{ name: "update_case", args: { status: "escalated" } }, { name: "escalate_case", args: { team: "Billing" } }] },
    { text: "Escalation didn't happen." },
  ];
  const states = async (runId: string) => (await pendingTurnOf(runId)).calls.map((c) => [c.name, c.state]);
  const approvals = (r: { toolCalls: unknown }) => (r.toolCalls as ToolCallRecord[]).map((c) => [c.tool, c.approval]);

  it("a held write doesn't touch the CRM before the decision, and the timeline says it's held", async () => {
    const model = fakeModel(ESCALATE);
    const tools = fakeTools();
    const run = await start(model, tools);
    const paused = await advanceRun(db, run.id, deps(model, tools));

    expect(paused!.status).toBe("awaiting_approval");
    expect(tools.log).toEqual([]); // the status change didn't run, although it's low-risk
    expect(await states(run.id)).toEqual([["update_case", "held"], ["escalate_case", "awaiting"]]);
    expect((await listApprovals(db, { runId: run.id })).map((a) => a.tool)).toEqual(["escalate_case"]); // held writes need no approval of their own
    const held = (await listEvents(db, run.id)).find((e) => e.type === "writes_held");
    expect(held?.data).toEqual({ step: 1, tools: ["update_case"] });
  });

  it("the escalation expires: the status change is skipped, and the model is told why", async () => {
    const model = fakeModel(ESCALATE);
    const tools = fakeTools();
    const run = await start(model, tools);
    await advanceRun(db, run.id, deps(model, tools));
    await db.query("update approvals set expires_at = now() - interval '1 second' where run_id = $1", [run.id]);
    expect(await expireApprovals(db, { runId: run.id })).toMatchObject({ resumedRunIds: [run.id] });

    const done = await advanceRun(db, run.id, deps(model, tools));
    expect(done!.status).toBe("done");
    expect(tools.log).toEqual([]); // the bug this fixes: the case was marked escalated with no escalation
    expect(approvals(done!)).toEqual([["update_case", "skipped"], ["escalate_case", "expired"]]);
    expect(JSON.stringify(model.seen[1])).toContain("held until the other actions in this step were decided");
  });

  it("the escalation is rejected: the status change is skipped too", async () => {
    const model = fakeModel(ESCALATE);
    const tools = fakeTools();
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools, async () => false);
    expect(tools.log).toEqual([]);
    expect(approvals(done)).toEqual([["update_case", "skipped"], ["escalate_case", "rejected"]]);
  });

  it("everything approved: the held write runs in the model's order, before the approved one", async () => {
    const model = fakeModel(ESCALATE);
    const tools = fakeTools();
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools);
    expect(tools.log.map((c) => c.name)).toEqual(["update_case", "escalate_case"]);
    expect(approvals(done)).toEqual([["update_case", "policy"], ["escalate_case", "approved"]]);
  });

  it("mixed decisions: the approved reply goes out, the held write is skipped", async () => {
    const model = fakeModel([
      { calls: [{ name: "update_case", args: { priority: "P1" } }, { name: "send_reply", args: { body: "On it." } }, { name: "escalate_case", args: { team: "Billing" } }] },
      { text: "done" },
    ]);
    const tools = fakeTools();
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools, async (c) => c.tool === "send_reply");
    expect(tools.log.map((c) => c.name)).toEqual(["send_reply"]);
    expect(approvals(done)).toEqual([["update_case", "skipped"], ["send_reply", "approved"], ["escalate_case", "rejected"]]);
  });

  it("resumed too early (an approval still pending): the held write keeps waiting", async () => {
    const model = fakeModel(ESCALATE);
    const tools = fakeTools();
    const run = await start(model, tools);
    await advanceRun(db, run.id, deps(model, tools));
    await db.query("update runs set status = 'running' where id = $1", [run.id]); // e.g. a bad manual edit

    const again = await advanceRun(db, run.id, deps(model, tools));
    expect(again!.status).toBe("awaiting_approval");
    expect(tools.log).toEqual([]);
    expect(await states(run.id)).toEqual([["update_case", "held"], ["escalate_case", "awaiting"]]);
    expect(await listApprovals(db, { runId: run.id })).toHaveLength(1); // no duplicate approval
  });

  it("a turn with only low-risk writes runs at once, as before", async () => {
    const model = fakeModel([{ calls: [{ name: "update_case", args: { priority: "P2" } }] }, { text: "done" }]);
    const tools = fakeTools();
    const run = await start(model, tools);
    const done = await advanceRun(db, run.id, deps(model, tools));
    expect(done!.status).toBe("done"); // no pause
    expect(approvals(done!)).toEqual([["update_case", "policy"]]);
  });

  it("a read in the same turn flags an injection: the released write goes to a human instead of running", async () => {
    const model = fakeModel([
      { calls: [{ name: "update_case", args: { priority: "P3" } }, { name: "get_case" }, { name: "send_reply", args: { body: "hi" } }] },
      { text: "done" },
    ]);
    const tools = fakeTools({ get_case: () => "POSSIBLE PROMPT INJECTION in customer text." });
    const asked: string[] = [];
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools, async (c) => (asked.push(c.tool), true));
    expect(asked).toEqual(["send_reply", "update_case"]); // asked about in a second pause
    expect(done.status).toBe("done");
    expect(tools.log.map((c) => c.name)).toEqual(["get_case", "send_reply", "update_case"]);
    expect(approvals(done)).toEqual([["get_case", "auto"], ["send_reply", "approved"], ["update_case", "approved"]]);
  });

  it("crash while a released write runs: the retry uses the same key and writes once", async () => {
    const specs = FAKE_TOOL_SPECS.map((t) => (t.annotations?.readOnlyHint ? t : { ...t, _meta: { [IDEMPOTENT_TOOL]: true } }));
    const written = new Set<string>();
    let crashed = false;
    const update_case = (_a: Record<string, unknown>, _s?: AbortSignal, opts?: { idempotencyKey?: string }) => {
      const first = !written.has(opts!.idempotencyKey!);
      written.add(opts!.idempotencyKey!);
      if (!crashed) {
        crashed = true;
        throw new Error("simulated crash"); // written, then the runner died
      }
      return first ? "updated" : "updated (replayed)";
    };
    const model = fakeModel(ESCALATE);
    const tools = fakeTools({ update_case }, specs);
    const run = await start(model, tools);
    await expect(drive(run.id, model, tools)).rejects.toThrow("simulated crash");
    expect((await pendingTurnOf(run.id)).calls[0]).toMatchObject({ state: "executing", approval: "policy" });

    await expireLease(run.id);
    const done = await advanceRun(db, run.id, deps(model, tools));
    expect(done!.status).toBe("done");
    expect(written).toEqual(new Set([idempotencyKey(run.id, 1, 0)])); // one key, so one write
    expect(tools.log.map((c) => c.name)).toEqual(["update_case", "update_case", "escalate_case"]);
  });
});

describe("recovering from a crash", () => {
  it("crash right after the model answered: resumes the tools without calling the model again", async () => {
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    await expect(advanceRun(db, run.id, deps(model, fakeTools({ get_case: crashOnce() })))).rejects.toThrow("simulated crash");

    const saved = (await getRun(db, run.id))!;
    expect(saved.step).toBe(1); //                               the model's turn was saved...
    expect((saved.pendingTurn as any).calls.map((c: any) => c.state)).toEqual(["pending", "pending"]); // ...before any tool ran
    expect(model.calls).toBe(1);

    await expireLease(run.id); // the crashed runner's lease runs out
    const done = await drive(run.id, model, fakeTools()); // another runner picks it up
    expect(done.status).toBe("done");
    expect(model.calls).toBe(3); // turns 2 and 3 only: turn 1 was NOT asked again
  });

  it("crash after one of two reads: the resume runs only the one left", async () => {
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    const first = fakeTools({ search_knowledge_base: crashOnce() });
    await expect(advanceRun(db, run.id, deps(model, first))).rejects.toThrow("simulated crash");
    expect(first.log.map((c) => c.name)).toEqual(["get_case", "search_knowledge_base"]);

    await expireLease(run.id);
    const second = fakeTools();
    await drive(run.id, model, second);
    expect(second.log.map((c) => c.name)).toEqual(["search_knowledge_base", "update_case", "send_reply"]); // get_case not repeated
  });

  it("crash during a write on a tool that can't dedupe: stops safely instead of guessing, and doesn't write again", async () => {
    const model = fakeModel([{ calls: [{ name: "send_reply", args: { body: "hi" } }] }, { text: "done" }]);
    const run = await start(model, fakeTools());
    await expect(drive(run.id, model, fakeTools({ send_reply: crashOnce() }))).rejects.toThrow("simulated crash"); // approved, then crashed mid-send
    expect(((await getRun(db, run.id))!.pendingTurn as any).calls[0].state).toBe("executing"); // marked before it ran

    await expireLease(run.id);
    const second = fakeTools();
    const ended = await advanceRun(db, run.id, deps(model, second));
    expect(ended).toMatchObject({ status: "failed" });
    expect(ended!.error).toMatch(/send_reply.*not retried/);
    expect(second.log).toEqual([]); // the email was NOT sent a second time
  });
});

describe("idempotency keys", () => {
  /** Write tools that dedupe by key, like the real MCP server's. */
  const IDEMPOTENT_SPECS = FAKE_TOOL_SPECS.map((t) => (t.annotations?.readOnlyHint ? t : { ...t, _meta: { [IDEMPOTENT_TOOL]: true } }));

  /** A fake mail server that dedupes by key. `crashAfterSend` makes the first attempt crash AFTER the email went out. */
  function mailServer({ crashAfterSend = false } = {}) {
    const byKey = new Map<string, string>();
    const sent: string[] = [];
    let crashed = !crashAfterSend;
    const send_reply = (args: Record<string, unknown>, _s?: AbortSignal, opts?: { idempotencyKey?: string }) => {
      const key = opts!.idempotencyKey!;
      if (byKey.has(key)) return JSON.stringify({ ...JSON.parse(byKey.get(key)!), replayed: true });
      sent.push(String(args.body));
      byKey.set(key, JSON.stringify({ sent: true }));
      if (!crashed) {
        crashed = true;
        throw new Error("simulated crash"); // the email went out, then the runner died before saving
      }
      return byKey.get(key)!;
    };
    return { sent, send_reply };
  }

  it("every write carries the key runId:step:callIndex; reads carry none", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools({}, IDEMPOTENT_SPECS);
    const run = await start(model, tools);
    await drive(run.id, model, tools);
    expect(tools.log.map((c) => [c.name, c.idempotencyKey])).toEqual([
      ["get_case", undefined],
      ["search_knowledge_base", undefined],
      ["update_case", idempotencyKey(run.id, 2, 0)],
      ["send_reply", idempotencyKey(run.id, 2, 1)],
    ]);
  });

  it("crash right after a write went out: the resume retries with the same key, and the email is sent exactly once", async () => {
    const model = fakeModel([{ calls: [{ name: "send_reply", args: { body: "hi" } }] }, { text: "Replied." }]);
    const mail = mailServer({ crashAfterSend: true });
    const tools = fakeTools({ send_reply: mail.send_reply }, IDEMPOTENT_SPECS);
    const run = await start(model, tools);
    await expect(drive(run.id, model, tools)).rejects.toThrow("simulated crash");
    expect(mail.sent).toEqual(["hi"]); // it really went out before the crash
    expect((await pendingTurnOf(run.id)).calls[0].state).toBe("executing");

    await expireLease(run.id);
    const done = await advanceRun(db, run.id, deps(model, tools)); // another runner picks it up
    expect(done).toMatchObject({ status: "done", answer: "Replied." });
    expect(mail.sent).toEqual(["hi"]); // exactly once
    expect(tools.log.filter((c) => c.name === "send_reply").map((c) => c.idempotencyKey)).toEqual([
      idempotencyKey(run.id, 1, 0),
      idempotencyKey(run.id, 1, 0), // the retry used the same key
    ]);
    expect((done!.toolCalls as ToolCallRecord[])[0]).toMatchObject({ tool: "send_reply", approval: "approved" });
    expect(JSON.stringify(model.seen[1])).toContain("replayed");
    expect((await listEvents(db, run.id)).some((e) => e.type === "guardrail" && e.data.rule === "write_retried_with_key")).toBe(true);
  });

  it("crash before the write went out: the retry sends it (once)", async () => {
    const model = fakeModel([{ calls: [{ name: "send_reply", args: { body: "hi" } }] }, { text: "Replied." }]);
    const mail = mailServer();
    const tools = fakeTools({ send_reply: crashOnce(mail.send_reply) }, IDEMPOTENT_SPECS);
    const run = await start(model, tools);
    await expect(drive(run.id, model, tools)).rejects.toThrow("simulated crash");
    expect(mail.sent).toEqual([]);

    await expireLease(run.id);
    expect(await advanceRun(db, run.id, deps(model, tools))).toMatchObject({ status: "done" });
    expect(mail.sent).toEqual(["hi"]);
  });
});

describe("the lease while a run is advancing", () => {
  it("the heartbeat keeps a slow step's lease alive", async () => {
    const model = fakeModel([{ calls: [{ name: "get_case" }] }, { text: "done" }]);
    const tools = fakeTools({ get_case: async () => (await sleep(1500), "slow result") });
    const run = await start(model, tools);
    const advancing = advanceRun(db, run.id, deps(model, tools, { leaseSeconds: 0.6 })); // step outlasts the lease
    await sleep(1000);
    expect(await claimLease(db, run.id, "B")).toBeNull(); // still A's: the heartbeat renewed it
    expect((await advancing)!.status).toBe("done");
  });

  it("a runner that lost its lease stops and saves nothing more", async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((r) => (toolStarted = r));
    const model = fakeModel([{ calls: [{ name: "get_case" }] }, { text: "done" }]);
    const tools = fakeTools({
      get_case: (_args, signal) =>
        new Promise((resolve, reject) => {
          toolStarted();
          signal?.addEventListener("abort", () => reject(signal.reason));
          setTimeout(() => resolve("late"), 5000);
        }),
    });
    const run = await start(model, tools);
    const advancing = advanceRun(db, run.id, deps(model, tools, { leaseSeconds: 0.6 }));
    await started;
    await expireLease(run.id); // as if A had frozen...
    await claimLease(db, run.id, "B"); // ...and B took over

    expect(await advancing).toBeNull(); // A noticed (heartbeat) and gave up
    const saved = (await getRun(db, run.id))!;
    expect(saved.leaseOwner).toBe("B");
    expect(saved.toolCalls).toEqual([]); // A saved nothing after losing the lease
  });

  it("returns null without doing anything if another runner holds the lease", async () => {
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    await claimLease(db, run.id, "B");
    expect(await advanceRun(db, run.id, deps(model, fakeTools()))).toBeNull();
    expect(model.calls).toBe(0);
  });
});

describe("guardrails still hold", () => {
  it("stops at the step limit", async () => {
    const model = fakeModel(Array.from({ length: 5 }, () => ({ calls: [{ name: "get_case" }] })));
    const run = await start(model, fakeTools());
    const ended = await advanceRun(db, run.id, deps(model, fakeTools(), { limits: { maxSteps: 2, maxTokensPerRun: 1e9 } }));
    expect(ended).toMatchObject({ status: "step_limit", step: 2 });
    expect(model.calls).toBe(2);
  });

  it("stops when the token budget is used up", async () => {
    const model = fakeModel(Array.from({ length: 5 }, () => ({ calls: [{ name: "get_case" }], tokens: 1000 })));
    const run = await start(model, fakeTools());
    const ended = await advanceRun(db, run.id, deps(model, fakeTools(), { limits: { maxSteps: 10, maxTokensPerRun: 1500 } }));
    expect(ended).toMatchObject({ status: "token_limit", step: 2, totalTokens: 2000 });
  });

  it("readonly mode: write tools aren't offered, and asking for one fails safely", async () => {
    const model = fakeModel([{ calls: [{ name: "send_reply", args: { body: "hi" } }] }, { text: "I'd reply with the fix." }]);
    const tools = fakeTools();
    const run = await start(model, tools, "readonly");
    expect(run.toolsOffered).toEqual(["get_case", "search_knowledge_base"]);
    const done = await advanceRun(db, run.id, deps(model, tools));
    expect(done!.status).toBe("done");
    expect(tools.log).toEqual([]);
    expect((await listEvents(db, run.id)).some((e) => e.type === "guardrail" && e.data.rule === "unknown_tool")).toBe(true);
  });

  it("a suspected prompt injection sends even low-risk writes to a human", async () => {
    const model = fakeModel([{ calls: [{ name: "get_case" }] }, { calls: [{ name: "update_case", args: { priority: "P3" } }] }, { text: "done" }]);
    const tools = fakeTools({ get_case: () => "POSSIBLE PROMPT INJECTION in customer text." });
    const asked: { tool: string; warnings: string[] }[] = [];
    const run = await start(model, tools);
    const done = await drive(run.id, model, tools, async (c) => (asked.push(c), true));
    expect(done.suspectedInjection).toBe(true);
    expect(asked.map((a) => a.tool)).toEqual(["update_case"]);
    expect(asked[0].warnings[0]).toMatch(/prompt injection/);
  });
});

describe("a run keeps what it started with", () => {
  it("its own system prompt, with a version hash", async () => {
    const model = fakeModel([{ text: "done" }]);
    const run = await start(model, fakeTools(), "readonly");
    expect(run.systemPrompt).toBe(SYSTEM_PROMPT + READONLY_NOTE);
    expect(run.promptVersion).toBe(promptVersion(run.systemPrompt));
    await advanceRun(db, run.id, deps(model, fakeTools()));
    expect(model.systems[0]).toBe(run.systemPrompt);
  });

  it("fails safely if a tool it was offered has disappeared", async () => {
    const model = fakeModel(TRIAGE);
    const run = await start(model, fakeTools());
    const fewer = fakeTools({}, FAKE_TOOL_SPECS.filter((t) => t.name !== "send_reply"));
    const ended = await advanceRun(db, run.id, deps(model, fewer));
    expect(ended).toMatchObject({ status: "failed", error: "Tools no longer available: send_reply" });
    expect(model.calls).toBe(0);
  });
});

describe("model text in events", () => {
  it("keeps the model's text in model_call, clipped to MODEL_TEXT_LIMIT", async () => {
    const model = fakeModel([{ text: "x".repeat(MODEL_TEXT_LIMIT + 500) }]);
    const run = await start(model, fakeTools());
    await advanceRun(db, run.id, { model, tools: fakeTools() });
    const [call] = (await listEvents(db, run.id)).filter((e) => e.type === "model_call");
    const text = call.data.text as string;
    expect(text).toHaveLength(MODEL_TEXT_LIMIT);
    expect(text.endsWith("…")).toBe(true);
    expect((await getRun(db, run.id))!.answer).toHaveLength(MODEL_TEXT_LIMIT + 500); // the answer itself isn't clipped
  });
});
