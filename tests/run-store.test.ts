import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { canTransition, InvalidTransitionError } from "../src/runs/state.js";
import {
  claimLease,
  createRun,
  getRun,
  LeaseLostError,
  listEvents,
  listRuns,
  pauseOrFinish,
  renewLease,
  saveCheckpoint,
} from "../src/runs/store.js";
import type { NewRun } from "../src/runs/types.js";

const NEW_RUN: NewRun = {
  task: "Triage support case CASE-1004.",
  mode: "full",
  systemPrompt: "You are a test agent.",
  toolsOffered: ["get_case", "send_reply"],
  contents: [{ role: "user", parts: [{ text: "Triage support case CASE-1004." }] }],
};

let db: Db;
beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
});
afterEach(async () => {
  await db.close();
});

/** Make a runner's lease run out, as if 60 seconds had passed. */
const expireLease = (runId: string) => db.query("update runs set lease_until = now() - interval '1 second' where id = $1", [runId]);

describe("creating and reading runs", () => {
  it("a new run is queued at version 0 with no owner", async () => {
    const run = await createRun(db, NEW_RUN);
    expect(run).toMatchObject({ status: "queued", version: 0, step: 0, leaseOwner: null, toolsOffered: ["get_case", "send_reply"] });
    expect(run.id).toMatch(/^run_/);
    expect(run.contents).toEqual(NEW_RUN.contents);
    expect(await getRun(db, run.id)).toEqual(run);
  });

  it("lists runs, newest first, optionally by status", async () => {
    const a = await createRun(db, NEW_RUN);
    const b = await createRun(db, NEW_RUN);
    await claimLease(db, b.id, "A");
    expect((await listRuns(db, { status: "queued" })).map((r) => r.id)).toEqual([a.id]);
    expect(await listRuns(db)).toHaveLength(2);
  });
});

describe("claiming the lease", () => {
  it("takes a free run, marks it running and bumps the version", async () => {
    const run = await createRun(db, NEW_RUN);
    const claimed = await claimLease(db, run.id, "A");
    expect(claimed).toMatchObject({ status: "running", leaseOwner: "A", version: 1 });
    expect(claimed!.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("only one of two runners racing for the same run wins", async () => {
    const run = await createRun(db, NEW_RUN);
    const [a, b] = await Promise.all([claimLease(db, run.id, "A"), claimLease(db, run.id, "B")]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it("can't take a run whose lease is still live", async () => {
    const run = await createRun(db, NEW_RUN);
    await claimLease(db, run.id, "A");
    expect(await claimLease(db, run.id, "B")).toBeNull();
  });

  it("can take over from a dead runner once its lease runs out", async () => {
    const run = await createRun(db, NEW_RUN);
    await claimLease(db, run.id, "A");
    await expireLease(run.id);
    expect(await claimLease(db, run.id, "B")).toMatchObject({ leaseOwner: "B", version: 2 });
  });

  it("won't take a run that is awaiting approval or finished", async () => {
    const run = await createRun(db, NEW_RUN);
    const a = await claimLease(db, run.id, "A");
    await pauseOrFinish(db, a!, "awaiting_approval");
    expect(await claimLease(db, run.id, "B")).toBeNull();
  });
});

describe("saving (fenced)", () => {
  it("a checkpoint saves progress, renews the lease and bumps the version", async () => {
    const run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    const saved = await saveCheckpoint(db, run, { step: 1, totalTokens: 1200, contents: [...run.contents, { role: "model" }] });
    expect(saved).toMatchObject({ step: 1, totalTokens: 1200, version: run.version + 1, leaseOwner: "A" });
    expect(saved.contents).toHaveLength(2);
    expect(saved.leaseUntil!.getTime()).toBeGreaterThanOrEqual(run.leaseUntil!.getTime());
  });

  it("the slow runner: A's stale save is turned away after B took over", async () => {
    const run = await createRun(db, NEW_RUN);
    const a = (await claimLease(db, run.id, "A"))!; // A takes the lease, calls the model...
    await expireLease(run.id); //                     ...freezes, and its lease runs out
    const b = (await claimLease(db, run.id, "B"))!; // B takes over
    await saveCheckpoint(db, b, { step: 4 }, [{ type: "step", data: { by: "B" } }]);

    // A wakes up and tries to save its old step 3
    await expect(saveCheckpoint(db, a, { step: 3 }, [{ type: "step", data: { by: "A" } }])).rejects.toBeInstanceOf(LeaseLostError);

    expect((await getRun(db, run.id))!.step).toBe(4); //               B's work is intact
    expect((await listEvents(db, run.id)).map((e) => [e.type, e.data])).toEqual([
      ["run_claimed", { step: 0, owner: "A", attempt: 1 }], // both claims are on the timeline...
      ["run_claimed", { step: 0, owner: "B", attempt: 2 }],
      ["step", { by: "B" }], //                                ...but only B's work: A's events were dropped
    ]);
  });

  it("a refused claim writes no event", async () => {
    const run = await createRun(db, NEW_RUN);
    await claimLease(db, run.id, "A");
    expect(await claimLease(db, run.id, "B")).toBeNull();
    expect((await listEvents(db, run.id)).map((e) => e.type)).toEqual(["run_claimed"]);
  });

  it("a runner can't save twice from the same loaded copy", async () => {
    const run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    await saveCheckpoint(db, run, { step: 1 });
    await expect(saveCheckpoint(db, run, { step: 1 })).rejects.toBeInstanceOf(LeaseLostError); // version moved
  });

  it("an expired lease nobody else took can still be saved (nothing changed under it)", async () => {
    const run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    await expireLease(run.id);
    expect(await saveCheckpoint(db, run, { step: 1 })).toMatchObject({ step: 1, leaseOwner: "A" });
  });

  it("a heartbeat renews the lease without bumping the version, and only for the owner", async () => {
    const run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    expect(await renewLease(db, run)).toBe(true);
    expect((await getRun(db, run.id))!.version).toBe(run.version); // so A's own next save still passes its fence
    await saveCheckpoint(db, run, { step: 1 }); // proves it
    await expireLease(run.id);
    await claimLease(db, run.id, "B");
    expect(await renewLease(db, run)).toBe(false); // A's heartbeat now reports the lease lost
  });

  it("can't save a run that was never claimed", async () => {
    const run = await createRun(db, NEW_RUN);
    await expect(saveCheckpoint(db, run, { step: 1 })).rejects.toBeInstanceOf(LeaseLostError);
  });
});

describe("pausing and finishing", () => {
  it("pausing for approval releases the lease, so any runner can continue later", async () => {
    const run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    const paused = await pauseOrFinish(db, run, "awaiting_approval", { pendingTurn: { calls: [{ name: "send_reply" }] } });
    expect(paused).toMatchObject({ status: "awaiting_approval", leaseOwner: null, leaseUntil: null });
    expect(paused.pendingTurn).toEqual({ calls: [{ name: "send_reply" }] });
  });

  it("finishing saves the answer and clears the paused turn", async () => {
    let run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    run = await saveCheckpoint(db, run, { pendingTurn: { calls: [] } });
    const done = await pauseOrFinish(db, run, "done", { answer: "Priority P2, escalated to Billing.", pendingTurn: null });
    expect(done).toMatchObject({ status: "done", answer: "Priority P2, escalated to Billing.", pendingTurn: null, leaseOwner: null });
  });

  it("refuses illegal status changes", async () => {
    let run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    run = await pauseOrFinish(db, run, "done");
    await expect(pauseOrFinish(db, { ...run, leaseOwner: "A" }, "failed")).rejects.toBeInstanceOf(InvalidTransitionError);
    expect(canTransition("done", "running")).toBe(false);
    expect(canTransition("awaiting_approval", "running")).toBe(true);
    expect(canTransition("queued", "done")).toBe(false);
  });
});

describe("events", () => {
  it("are saved with emails and phone numbers masked", async () => {
    const run = (await claimLease(db, (await createRun(db, NEW_RUN)).id, "A"))!;
    await saveCheckpoint(db, run, { step: 1 }, [{ type: "tool_call", data: { to: "priya.raman@tidewell.example", phone: "+91 98765 43210" } }]);
    const event = (await listEvents(db, run.id)).find((e) => e.type === "tool_call")!;
    expect(JSON.stringify(event.data)).not.toContain("priya.raman@");
    expect(event.data).toEqual({ to: "p***@tidewell.example", phone: "[phone]" });
  });
});

describe("persistence", () => {
  it("a paused run survives closing the database and opening it again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pglite-"));
    try {
      let disk = await openDb({ engine: "pglite", dir });
      await migrate(disk);
      const run = (await claimLease(disk, (await createRun(disk, NEW_RUN)).id, "A"))!;
      const paused = await pauseOrFinish(disk, run, "awaiting_approval", { step: 3, pendingTurn: { calls: [{ name: "send_reply" }] } });
      await disk.close(); // "the process dies"

      disk = await openDb({ engine: "pglite", dir }); // a new process, a new connection
      expect(await getRun(disk, run.id)).toEqual(paused);
      await disk.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
