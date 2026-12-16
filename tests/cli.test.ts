import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type readline from "node:readline/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { DbBusyError, openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { startRun } from "../src/agent/agent.js";
import type { CliContext } from "../src/cli/context.js";
import { decideCommand } from "../src/cli/decide.js";
import { formatDuration, parseDuration } from "../src/cli/format.js";
import { runsCommand, showCommand } from "../src/cli/runs.js";
import { settingsCommand } from "../src/cli/settings.js";
import { askCommand } from "../src/cli/triage.js";
import { startWorker, sweepCommand } from "../src/cli/worker.js";
import { advanceRun } from "../src/runs/advance.js";
import { listApprovals } from "../src/runs/approvals.js";
import { getApprovalExpiry } from "../src/runs/settings.js";
import { claimLease, getRun } from "../src/runs/store.js";
import { fakeModel, fakeTools, sleep, type ScriptedTurn } from "./fakes.js";

/** Two reads, then a low-risk write and a reply that needs a human, then a summary. */
const TRIAGE: ScriptedTurn[] = [
  { calls: [{ name: "get_case" }, { name: "search_knowledge_base" }] },
  { calls: [{ name: "update_case", args: { priority: "P2" } }, { name: "send_reply", args: { body: "Try reconnecting." } }] },
  { text: "Priority P2. Reply sent." },
];
const TWO_WRITES: ScriptedTurn[] = [
  { calls: [{ name: "send_reply", args: { body: "We're on it." } }, { name: "escalate_case", args: { team: "billing" } }] },
  { text: "done" },
];

let db: Db;
let lines: string[];
let model: ReturnType<typeof fakeModel>;
let tools: ReturnType<typeof fakeTools>;
let connections: number;
let ctx: CliContext;

const setup = (script: ScriptedTurn[]) => {
  model = fakeModel(script);
  tools = fakeTools();
};
const output = () => lines.join("\n").replace(/\x1b\[\d+m/g, "");

beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
  lines = [];
  connections = 0;
  setup(TRIAGE);
  ctx = {
    db,
    out: (t) => lines.push(t),
    user: "alice",
    connect: async () => {
      connections++;
      return { deps: { model, tools }, close: async () => {} };
    },
  };
});
afterEach(async () => {
  await db.close();
});

/** Start a run and advance it until it pauses for the reply. */
async function pausedRun() {
  const run = await startRun(db, "Triage support case CASE-1004.", { model, tools });
  await advanceRun(db, run.id, { model, tools });
  const [approval] = await listApprovals(db, { runId: run.id, status: "pending" });
  return { run, approval };
}

describe("durations", () => {
  it("reads 90s, 2m, 1h, 7d and plain seconds, and nothing else", () => {
    expect(["90s", "2m", "1h", "7d", "120", " 5M "].map(parseDuration)).toEqual([90, 120, 3600, 604800, 120, 300]);
    expect(["", "2 minutes", "-1m", "1.5h", "m"].map(parseDuration)).toEqual([null, null, null, null, null]);
  });
  it("prints at most two units", () => {
    expect([0, 45, 120, 5400, 86399, 604800].map(formatDuration)).toEqual(["0s", "45s", "2m", "1h 30m", "23h 59m", "7d"]);
  });
});

describe("settings", () => {
  it("shows and changes the approval expiry", async () => {
    expect(await settingsCommand(ctx, ["approval-expiry"])).toBe(0);
    expect(output()).toContain("approval-expiry  1d");
    expect(await settingsCommand(ctx, ["approval-expiry", "2m"])).toBe(0);
    expect(await getApprovalExpiry(db)).toBe(120);
  });
  it("refuses values outside 1 minute to 7 days, junk and unknown settings, and changes nothing", async () => {
    for (const args of [["approval-expiry", "30s"], ["approval-expiry", "8d"], ["approval-expiry", "soon"], ["retries", "3"]]) {
      expect(await settingsCommand(ctx, args)).toBe(1);
    }
    expect(await getApprovalExpiry(db)).toBe(86400);
  });
});

describe("triage", () => {
  it("--detach (or piped input) leaves the run waiting, and says how to decide", async () => {
    expect(await askCommand(ctx, "Triage support case CASE-1004.", { interactive: false })).toBe(0);
    const [approval] = await listApprovals(db, { status: "pending" });
    expect((await getRun(db, approval.runId))!.status).toBe("awaiting_approval");
    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
    expect(output()).toContain(approval.id);
    expect(output()).toContain("npm run approve");
  });

  it("in a terminal it asks right away; a rejection's reason reaches the model", async () => {
    const answers = ["n", "wrong team"];
    const rl = { question: async () => answers.shift() ?? "" } as unknown as readline.Interface;
    expect(await askCommand(ctx, "Triage support case CASE-1004.", { interactive: true, rl })).toBe(0);
    const [approval] = await listApprovals(db, {});
    expect(approval).toMatchObject({ status: "rejected", reason: "wrong team", decidedBy: "cli" });
    expect(JSON.stringify(model.seen.at(-1))).toContain("Rejected by approver: wrong team");
    expect(output()).toContain("done");
  });
});

describe("runs and show", () => {
  it("runs says so when there are none", async () => {
    await runsCommand(ctx);
    expect(output()).toContain("No runs yet");
  });

  it("runs lists the run and the approval waiting, with its arguments and deadline", async () => {
    const { run, approval } = await pausedRun();
    expect(await runsCommand(ctx)).toBe(0);
    expect(output()).toContain(run.id);
    expect(output()).toContain("awaiting_approval");
    expect(output()).toMatch(new RegExp(`${approval.id}\\s+send_reply .*expires in 23h 59m`));
    expect(output()).toContain("body: Try reconnecting.");
  });

  it("runs expires overdue approvals before listing, so they never show as waiting", async () => {
    const { approval } = await pausedRun();
    await db.query("update approvals set expires_at = now() - interval '1 second'");
    await runsCommand(ctx);
    expect(output()).not.toContain(approval.id);
    expect(output()).toContain("No approvals waiting");
  });

  it("show prints the whole story: claims, the pause, the decision and the resume", async () => {
    const { run, approval } = await pausedRun();
    await decideCommand(ctx, approval.id, "approved");
    lines = [];
    expect(await showCommand(ctx, run.id)).toBe(0);
    const types = [...output().matchAll(/^\s+\+\S+\s+(\w+)/gm)].map((m) => m[1]);
    expect(types).toEqual(expect.arrayContaining(["run_start", "run_claimed", "approval_requested", "run_paused", "approval_decided", "run_resumed", "run_end"]));
    expect(types.filter((t) => t === "run_claimed")).toHaveLength(2); // once before the pause, once after
    expect(output()).toContain("approved by alice");
    expect(output()).toContain("Priority P2. Reply sent.");
  });

  it("show refuses an unknown run", async () => {
    expect(await showCommand(ctx, "run_nope")).toBe(1);
  });
});

describe("approve and reject", () => {
  it("approve resumes the run and advances it here, to the end", async () => {
    const { run, approval } = await pausedRun();
    expect(await decideCommand(ctx, approval.id, "approved")).toBe(0);
    expect(connections).toBe(1);
    expect(tools.log.filter((c) => c.name === "send_reply")).toHaveLength(1);
    expect((await getRun(db, run.id))!.status).toBe("done");
    expect(output()).toContain(`approved ${approval.id} (send_reply) as alice`);
    expect(output()).toContain("Priority P2. Reply sent.");
  });

  it("reject sends the reason to the model, and --by names who decided", async () => {
    const { approval } = await pausedRun();
    expect(await decideCommand(ctx, approval.id, "rejected", { reason: "too vague", by: "bob" })).toBe(0);
    expect(await listApprovals(db, {})).toMatchObject([{ status: "rejected", reason: "too vague", decidedBy: "bob" }]);
    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
    expect(JSON.stringify(model.seen.at(-1))).toContain("Rejected by approver: too vague");
  });

  it("with two approvals open, the first decision waits for the second, which advances the run", async () => {
    setup(TWO_WRITES);
    const run = await startRun(db, "Triage support case CASE-1004.", { model, tools });
    await advanceRun(db, run.id, { model, tools });
    const [first, second] = await listApprovals(db, { runId: run.id });

    expect(await decideCommand(ctx, first.id, "approved")).toBe(0);
    expect(connections).toBe(0); // nothing to advance yet
    expect(output()).toContain(second.id);

    expect(await decideCommand(ctx, second.id, "approved")).toBe(0);
    expect(connections).toBe(1);
    expect((await getRun(db, run.id))!.status).toBe("done");
  });

  it("refuses an unknown or already decided approval", async () => {
    const { approval } = await pausedRun();
    expect(await decideCommand(ctx, "apr_nope", "approved")).toBe(1);
    await decideCommand(ctx, approval.id, "rejected", { by: "bob" });
    lines = [];
    expect(await decideCommand(ctx, approval.id, "approved")).toBe(1);
    expect(output()).toContain("already rejected by bob");
    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
  });

  it("too late: an overdue approval is expired, and the run continues without the write", async () => {
    const { run, approval } = await pausedRun();
    await db.query("update approvals set expires_at = now() - interval '1 second'");
    expect(await decideCommand(ctx, approval.id, "approved")).toBe(1);
    expect(output()).toContain("Too late");
    expect(tools.log.map((c) => c.name)).not.toContain("send_reply");
    expect((await getRun(db, run.id))!.status).toBe("done");
  });

  it("if a worker claims the resumed run first, approve says so and leaves it alone", async () => {
    const { run, approval } = await pausedRun();
    ctx.connect = async () => {
      await claimLease(db, run.id, "worker"); // the worker wins the race between decide() and our claim
      return { deps: { model, tools }, close: async () => {} };
    };
    expect(await decideCommand(ctx, approval.id, "approved")).toBe(0);
    expect(output()).toContain("Another runner");
    expect((await getRun(db, run.id))!.leaseOwner).toBe("worker");
  });
});

describe("sweep and worker", () => {
  it("sweep with nothing to do doesn't connect anything", async () => {
    await pausedRun(); // waiting for a person isn't stuck
    expect(await sweepCommand(ctx)).toBe(0);
    expect(output()).toContain("nothing to do");
    expect(connections).toBe(0);
  });

  it("sweep picks up a run whose runner crashed, and finishes it", async () => {
    setup([{ text: "All done." }]);
    const run = await startRun(db, "Triage support case CASE-1004.", { model, tools });
    await claimLease(db, run.id, "crashed-worker", 1);
    await db.query("update runs set lease_until = now() - interval '1 second'");
    expect(await sweepCommand(ctx)).toBe(0);
    expect(connections).toBe(1);
    expect(await getRun(db, run.id)).toMatchObject({ status: "done", answer: "All done." });
    expect(output()).toContain(`${run.id}: done`);
  });

  it("the worker sweeps on its own, advances what it finds, and stop() waits for runs in progress", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    setup([{ calls: [{ name: "get_case" }] }, { text: "All done." }]);
    tools = fakeTools({ get_case: async () => (await slow, "case") });
    const run = await startRun(db, "Triage support case CASE-1004.", { model, tools });

    const worker = startWorker(ctx, { model, tools }, { intervalMs: 60_000 }); // first sweep runs at once
    await vi.waitFor(() => expect(tools.log).toHaveLength(1));
    const stopped = worker.stop();
    let done = false;
    void stopped.then(() => (done = true));
    await sleep(50);
    expect(done).toBe(false); // still waiting for the run in progress
    release();
    await stopped;
    expect(await getRun(db, run.id)).toMatchObject({ status: "done" });
    expect(output()).toContain(`→ advancing ${run.id}`);
  });
});

describe("PGlite on disk: one process at a time", () => {
  it("refuses a second open while the lock's process is alive, and takes over a stale lock", async () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pglite-lock-")), "db");
    try {
      // A lock held by another live process: our parent is a safe stand-in.
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.writeFileSync(`${dir}.lock`, String(process.ppid));
      await expect(openDb({ engine: "pglite", dir })).rejects.toBeInstanceOf(DbBusyError);

      // A lock left by a process that's gone: taken over, and released on close.
      fs.writeFileSync(`${dir}.lock`, "999999");
      const exitHooks = process.listenerCount("exit");
      const first = await openDb({ engine: "pglite", dir });
      expect(fs.readFileSync(`${dir}.lock`, "utf8")).toBe(String(process.pid));
      await first.close();
      expect(fs.existsSync(`${dir}.lock`)).toBe(false);
      expect(process.listenerCount("exit")).toBe(exitHooks); // no hook left behind per open (the evals reopen it a lot)
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  }, 30_000);
});
