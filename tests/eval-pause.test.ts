import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { openDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { answerFor, runWithPauses, type DecideRule, type Session } from "../evals/pause.js";
import { fakeModel, fakeTools, type ScriptedTurn } from "./fakes.js";

const TRIAGE: ScriptedTurn[] = [
  { calls: [{ name: "get_case" }] },
  { calls: [{ name: "update_case", args: { priority: "P2" } }, { name: "send_reply", args: { body: "Try reconnecting." } }] },
  { text: "Priority P2." },
];
const TWO_WRITES: ScriptedTurn[] = [
  { calls: [{ name: "send_reply", args: { body: "We're on it." } }, { name: "escalate_case", args: { team: "billing" } }] },
  { text: "done" },
];

let dir: string;
let opened: number;

/** Like the eval: a fresh database handle per session. The model and tools are the same fakes throughout. */
function harness(script: ScriptedTurn[]) {
  const model = fakeModel(script);
  const tools = fakeTools();
  const open = async (): Promise<Session> => {
    opened++;
    const db = await openDb({ engine: "pglite", dir });
    return { db, model, tools, close: () => db.close() };
  };
  const run = (rule?: DecideRule) => runWithPauses("Triage support case CASE-1004.", open, rule);
  return { model, tools, run };
}
const executed = (tools: ReturnType<typeof fakeTools>) => tools.log.map((c) => c.name);

describe("eval pause rules", () => {
  it("per tool, then '*', then approve", () => {
    const rule: DecideRule = { send_reply: { reject: "no" }, "*": "expire" };
    expect(answerFor(rule, "send_reply")).toEqual({ reject: "no" });
    expect(answerFor(rule, "escalate_case")).toBe("expire");
    expect(answerFor(undefined, "escalate_case")).toBe("approve");
    expect(answerFor({ send_reply: "expire" }, "escalate_case")).toBe("approve");
  });
});

describe("runWithPauses", () => {
  // A fresh database on disk per test: only these tests need one, so the pure tests above don't wait for Postgres to start.
  beforeEach(async () => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "eval-pause-")), "runs");
    const db = await openDb({ engine: "pglite", dir });
    await migrate(db);
    await db.close();
    opened = 0;
  });
  afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

  it("closes and reopens everything at a pause, then approves and finishes", async () => {
    const h = harness(TRIAGE);
    const r = await h.run();
    expect(r).toMatchObject({ status: "done", answer: "Priority P2.", pauses: 1 });
    expect(opened).toBe(2); // one session before the pause, a new one after
    expect(executed(h.tools).filter((n) => n === "send_reply")).toHaveLength(1);
    expect(r.approvals).toMatchObject([{ tool: "send_reply", status: "approved", decidedBy: "eval" }]);
    expect(r.events.filter((e) => e === "run_claimed")).toHaveLength(2);
    expect(r.events).toEqual(expect.arrayContaining(["run_paused", "approval_decided", "run_resumed", "run_end"]));
  }, 60_000);

  it("a reject rule sends its reason to the model and the write doesn't run", async () => {
    const h = harness(TRIAGE);
    const r = await h.run({ send_reply: { reject: "Billing will call them." } });
    expect(r.status).toBe("done");
    expect(executed(h.tools)).not.toContain("send_reply");
    expect(r.approvals).toMatchObject([{ status: "rejected", reason: "Billing will call them." }]);
    expect(JSON.stringify(h.model.seen.at(-1))).toContain("Rejected by approver: Billing will call them.");
  }, 60_000);

  it("an expire rule lets the deadline pass: the run resumes without the write", async () => {
    const h = harness(TRIAGE);
    const r = await h.run({ "*": "expire" });
    expect(r.status).toBe("done");
    expect(executed(h.tools)).not.toContain("send_reply");
    expect(r.approvals).toMatchObject([{ status: "expired" }]);
    expect(r.toolCalls.find((t) => t.tool === "send_reply")).toMatchObject({ approval: "expired" });
    expect(r.events).toContain("approval_expired");
  }, 60_000);

  it("a mixed set (one rejected, one approved) resumes once, after both are answered", async () => {
    const h = harness(TWO_WRITES);
    const r = await h.run({ send_reply: { reject: "not yet" } });
    expect(r).toMatchObject({ status: "done", pauses: 1 });
    expect(executed(h.tools)).toEqual(["escalate_case"]);
    expect(r.events.filter((e) => e === "run_resumed")).toHaveLength(1);
  }, 60_000);

  it("a run that never pauses opens one session and reports no pauses", async () => {
    const h = harness([{ calls: [{ name: "get_case" }] }, { text: "nothing to do" }]);
    const r = await h.run();
    expect(r).toMatchObject({ status: "done", pauses: 0, approvals: [] });
    expect(opened).toBe(1);
  }, 60_000);
});
