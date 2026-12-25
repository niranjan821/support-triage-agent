import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep test runs out of the real logs/audit.jsonl (read when audit.ts loads, so set it first).
vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  process.env.AUDIT_PATH = `${tmpdir()}/triage-test-audit.jsonl`;
});

import { openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { startRun } from "../src/agent/agent.js";
import { lastEventId, type FeedEvent } from "../src/runs/store.js";
import { createApp, type App } from "../src/server/app.js";
import { createEventHub, parseLastEventId, REPLAY_LIMIT, type EventHub } from "../src/server/events.js";
import { fakeModel, fakeTools, sleep } from "./fakes.js";

let db: Db;
let hub: EventHub;
let app: App;
let clock: number;
let runId: string;

beforeEach(async () => {
  db = await openDb({ engine: "pglite" });
  await migrate(db);
  clock = 0;
  // A timer far in the future: tests read with hub.poll(), so nothing happens behind their back.
  hub = createEventHub(db, { intervalMs: 60_000, now: () => clock });
  app = makeApp(hub);
  const run = await startRun(db, "Triage support case CASE-1004.", { model: fakeModel([]), tools: fakeTools() });
  runId = run.id;
});
afterEach(async () => {
  hub.close();
  await db.close();
});

const makeApp = (events: EventHub) =>
  createApp({ db, deps: { model: fakeModel([]), tools: fakeTools() }, schedule: () => {}, events });

/** Save an event row, with an explicit id when the test needs a gap or an out-of-order commit. */
async function insertEvent(type: string, id?: number) {
  if (id === undefined) {
    await db.query("insert into run_events (run_id, type, data) values ($1, $2, '{}')", [runId, type]);
  } else {
    await db.query("insert into run_events (id, run_id, type, data) values ($1, $2, $3, '{}')", [id, runId, type]);
  }
}

/** Subscribe straight to the hub and collect the ids it sends. */
function collect(h = hub) {
  const got: number[] = [];
  let closed = false;
  const unsubscribe = h.subscribe({ send: (e) => got.push(e.id), close: () => (closed = true) });
  return { got, unsubscribe, closed: () => closed };
}

describe("event hub", () => {
  it("starts from now: sends rows saved after the first subscriber, not before", async () => {
    await insertEvent("before");
    const base = await lastEventId(db);
    const sub = collect();
    await hub.poll();
    await insertEvent("after");
    await hub.poll();
    expect(sub.got).toEqual([base + 1]);
  });

  it("sends a row that commits after a higher id (bigserial ids aren't in commit order)", async () => {
    const sub = collect();
    await hub.poll();
    const base = await lastEventId(db);
    await insertEvent("commits first", base + 2);
    await hub.poll();
    await insertEvent("commits second", base + 1);
    await hub.poll();
    await hub.poll();
    expect(sub.got).toEqual([base + 2, base + 1]); // both sent, each once
  });

  it("stops waiting for a missing id after the timeout (a rolled-back insert)", async () => {
    const sub = collect();
    await hub.poll();
    const base = await lastEventId(db);
    await insertEvent("a", base + 3); // base+1 and base+2 are missing
    await hub.poll();
    clock += 1000;
    await insertEvent("late but in time", base + 1);
    await hub.poll();
    clock += 1500; // base+2 has now been missing for 2.5s
    await hub.poll();
    await insertEvent("too late", base + 2); // the cursor has moved past it
    await insertEvent("next", base + 4);
    await hub.poll();
    expect(sub.got).toEqual([base + 3, base + 1, base + 4]);
  });

  it("doesn't query while nobody is connected, and stops when the last one leaves", async () => {
    const quick = createEventHub(db, { intervalMs: 5 });
    const reads = vi.spyOn(db, "query");
    const readsOfEvents = () => reads.mock.calls.filter(([sql]) => sql.includes("from run_events")).length;

    await sleep(30);
    expect(readsOfEvents()).toBe(0);

    const sub = collect(quick);
    await sleep(30);
    expect(readsOfEvents()).toBeGreaterThan(1);

    sub.unsubscribe();
    await sleep(10); // let a read in flight finish
    const after = readsOfEvents();
    await sleep(30);
    expect(readsOfEvents()).toBe(after);
    quick.close();
  });

  it("close() ends every stream and refuses new ones", () => {
    const sub = collect();
    hub.close();
    expect(sub.closed()).toBe(true);
    expect(hub.subscribers).toBe(0);
    expect(collect().closed()).toBe(true);
  });
});

/** Reads server-sent events from a response, one at a time. */
function sseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    /** The next message (comments included, as { comment }), or null when the stream ends. */
    async next(timeoutMs = 2000): Promise<Record<string, string> | null> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const msg: Record<string, string> = {};
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) msg.comment = line.slice(1).trim();
            else {
              const i = line.indexOf(": ");
              msg[line.slice(0, i)] = line.slice(i + 2);
            }
          }
          return msg;
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("timed out waiting for an event");
        const chunk = await Promise.race([reader.read(), sleep(left).then(() => "timeout" as const)]);
        if (chunk === "timeout") continue;
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

const open = async (lastId?: number, a = app) =>
  sseReader(await a.request("/api/events", { headers: lastId === undefined ? {} : { "Last-Event-ID": String(lastId) } }));

/** Wait until the hub has a subscriber (the stream signs up as it starts). */
async function connected(n = 1) {
  while (hub.subscribers < n) await sleep(1);
}

describe("GET /api/events", () => {
  it("streams new events with the row id, the type, and the run", async () => {
    const stream = await open();
    await connected();
    await hub.poll();
    await insertEvent("tool_call");
    await hub.poll();

    const msg = await stream.next();
    expect(msg).toMatchObject({ id: String(await lastEventId(db)), event: "tool_call" });
    expect(JSON.parse(msg!.data)).toMatchObject({ runId });
    await stream.cancel();
  });

  it("replays what was missed after Last-Event-ID, then goes live, sending nothing twice", async () => {
    const first = await open(); // keeps the hub running, its cursor at "now"
    await connected();
    await hub.poll();
    const base = await lastEventId(db);
    await insertEvent("missed 1");
    await insertEvent("missed 2");

    const second = await open(base);
    expect((await second.next())?.id).toBe(String(base + 1));
    expect((await second.next())?.id).toBe(String(base + 2));

    // The hub reads the same two rows now: the reconnected stream already has them.
    await hub.poll();
    await insertEvent("live");
    await hub.poll();
    expect((await second.next())?.id).toBe(String(base + 3));
    await Promise.all([first.cancel(), second.cancel()]);
  });

  it("holds live events that arrive during the replay and sends them after, without repeats", async () => {
    await insertEvent("missed");
    const missedId = await lastEventId(db);
    const live = (id: number): FeedEvent => ({ id, runId, type: "live", data: {}, ts: new Date() });
    // A hub that sends two events the moment the stream subscribes, i.e. before its replay is done.
    const eager: EventHub = {
      subscribe(sub) {
        sub.send(live(missedId)); // also in the replay
        sub.send(live(missedId + 1));
        return () => {};
      },
      poll: async () => {},
      close: () => {},
      subscribers: 0,
      heartbeatMs: 60_000,
    };
    const stream = await open(missedId - 1, makeApp(eager));
    expect(await stream.next()).toMatchObject({ id: String(missedId), event: "missed" });
    expect(await stream.next()).toMatchObject({ id: String(missedId + 1), event: "live" });
    await stream.cancel();
  });

  it("tells the browser to reload when it has missed too much to replay", async () => {
    const base = await lastEventId(db);
    await db.query("insert into run_events (run_id, type, data) select $1, 'x', '{}' from generate_series(1, $2::int)", [runId, REPLAY_LIMIT]);
    const stream = await open(base);
    expect(await stream.next()).toMatchObject({ event: "reset" });
    await stream.cancel();
  });

  it("sends a heartbeat comment so idle streams stay open", async () => {
    hub.close();
    hub = createEventHub(db, { intervalMs: 60_000, heartbeatMs: 10 });
    const stream = await open(undefined, makeApp(hub));
    expect(await stream.next()).toEqual({ comment: "ping" });
    await stream.cancel();
  });

  it("unsubscribes when the browser goes away, and ends when the hub closes", async () => {
    const leaving = await open();
    await connected();
    await leaving.cancel();
    while (hub.subscribers > 0) await sleep(1);

    const staying = await open();
    await connected();
    hub.close();
    expect(await staying.next()).toBeNull();
  });

  it("ignores a Last-Event-ID that isn't a row id", () => {
    expect(parseLastEventId("812")).toBe(812);
    for (const bad of [undefined, "", "abc", "-1", "1.5", "9".repeat(20)]) expect(parseLastEventId(bad)).toBeUndefined();
  });
});
