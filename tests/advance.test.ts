import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { READONLY_NOTE, runAgent, startRun, SYSTEM_PROMPT } from "../src/agent/agent.js";
import { advanceRun, type AdvanceDeps, type ToolCallRecord } from "../src/runs/advance.js";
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

const yes = async () => true;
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
  approve: yes,
  ...extra,
});

describe("a run from start to finish", () => {
  it("does the same work as the old loop, and saves it", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const asked: string[] = [];
    const run = await start(model, tools);
    const done = await advanceRun(db, run.id, deps(model, tools, { approve: async (c) => (asked.push(c.tool), true) }));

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
    expect(types[0]).toBe("run_start");
    expect(types.at(-1)).toBe("run_end");
  });

  it("a rejected write doesn't run, and the model is told", async () => {
    const model = fakeModel(TRIAGE);
    const tools = fakeTools();
    const run = await start(model, tools);
    const done = await advanceRun(db, run.id, deps(model, tools, { approve: async () => false }));

    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
    const reply = (done!.toolCalls as ToolCallRecord[]).find((c) => c.tool === "send_reply")!;
    expect(reply.approval).toBe("rejected");
    expect(JSON.stringify(model.seen[2])).toContain("Rejected by human reviewer");
  });

  it("runAgent still returns the same result shape (CLI and evals unchanged)", async () => {
    const r = await runAgent("Triage support case CASE-1004.", { db, model: fakeModel(TRIAGE), tools: fakeTools(), approve: yes });
    expect(r).toMatchObject({ status: "done", steps: 3, totalTokens: 300 });
    expect(r.runId).toMatch(/^run_/);
    expect(r.toolCalls).toHaveLength(4);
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
    const done = await advanceRun(db, run.id, deps(model, fakeTools())); // another runner picks it up
    expect(done!.status).toBe("done");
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
    await advanceRun(db, run.id, deps(model, second));
    expect(second.log.map((c) => c.name)).toEqual(["search_knowledge_base", "update_case", "send_reply"]); // get_case not repeated
  });

  it("crash during a write: stops safely instead of guessing, and doesn't write again", async () => {
    const model = fakeModel([{ calls: [{ name: "send_reply", args: { body: "hi" } }] }, { text: "done" }]);
    const run = await start(model, fakeTools());
    await expect(advanceRun(db, run.id, deps(model, fakeTools({ send_reply: crashOnce() })))).rejects.toThrow("simulated crash");
    expect(((await getRun(db, run.id))!.pendingTurn as any).calls[0].state).toBe("executing"); // marked before it ran

    await expireLease(run.id);
    const second = fakeTools();
    const ended = await advanceRun(db, run.id, deps(model, second));
    expect(ended).toMatchObject({ status: "failed" });
    expect(ended!.error).toMatch(/send_reply.*not retried/);
    expect(second.log).toEqual([]); // the email was NOT sent a second time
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
    const done = await advanceRun(db, run.id, deps(model, tools, { approve: async (c) => (asked.push(c), true) }));
    expect(done!.suspectedInjection).toBe(true);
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
