// The event hub: one reader of run_events per server, shared by every open stream.
//
// While at least one browser is connected it reads new rows every 500ms and hands each
// one to every subscriber. With nobody connected it doesn't query at all.
//
// The hard part: bigserial ids are handed out when a row is INSERTed, not when its
// transaction commits. Two runs saving at once can get ids 102 and 103 and commit 103
// first. A reader that only remembers "the last id I saw" would read 103, move past 102
// and never send it. So the hub keeps a cursor that only moves over ids it has sent:
//
//   sent: 101, 103        cursor stays at 101: 102 is a gap
//   next read: 102 shows up → send it, cursor moves to 103
//
// A gap can also be a rolled-back insert (sequences don't give ids back), which will
// never show up. After GAP_TIMEOUT_MS the hub stops waiting for it and moves on.
// Ids above the cursor that were already sent are excluded from the query, so a held
// gap never makes the hub send a row twice.
//
// Design: docs/design/web-ui.md, "Live updates".
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { Db } from "../db/client.js";
import { eventsAfter, lastEventId, type FeedEvent } from "../runs/store.js";

export interface HubOptions {
  /** How often to read new rows while someone is connected. */
  intervalMs?: number;
  /** How long a missing id is waited for before it's taken as a rollback. */
  gapTimeoutMs?: number;
  /** How often each stream sends a comment so proxies don't close it (used by the route). */
  heartbeatMs?: number;
  onError?: (err: unknown) => void;
  now?: () => number;
}

export interface Subscriber {
  send(event: FeedEvent): void;
  /** The hub is shutting down: end the stream. */
  close(): void;
}

export interface EventHub {
  /** Start receiving new events. Returns the function that stops them. */
  subscribe(sub: Subscriber): () => void;
  /** Read once now (tests use this instead of waiting for the timer). */
  poll(): Promise<void>;
  /** Stop reading and end every stream (before the server closes: open streams never end on their own). */
  close(): void;
  readonly subscribers: number;
  readonly heartbeatMs: number;
}

export const POLL_INTERVAL_MS = 500;
export const GAP_TIMEOUT_MS = 2000;
export const HEARTBEAT_MS = 15_000;

export function createEventHub(db: Db, opts: HubOptions = {}): EventHub {
  const intervalMs = opts.intervalMs ?? POLL_INTERVAL_MS;
  const gapTimeoutMs = opts.gapTimeoutMs ?? GAP_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const onError = opts.onError ?? ((err) => console.error("[events] read failed:", err));

  const subs = new Set<Subscriber>();
  let ready: Promise<void> | null = null; // set while running: the cursor's first read
  let timer: NodeJS.Timeout | undefined;
  let polling: Promise<void> | null = null;
  let closed = false;

  // Every id up to the cursor is sent (or given up on).
  let cursor = 0;
  // Ids above the cursor that were sent: skipped by the next read.
  let sent = new Set<number>();
  // Missing ids below the highest one sent, and when each was first noticed.
  let gaps = new Map<number, number>();

  function start() {
    // Start from now: the page loads the current state from the REST routes.
    // (A row being saved at this very moment with an id below the newest can be missed: the
    // browser's first read of the REST routes after connecting covers it.)
    ready = lastEventId(db).then((id) => {
      cursor = id;
      sent = new Set();
      gaps = new Map();
    });
    schedule();
  }

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    ready = null;
  }

  function schedule() {
    clearTimeout(timer); // a quick stop and start can leave an old read's reschedule pending: keep one timer
    timer = setTimeout(() => {
      void poll().finally(() => {
        if (ready && !closed) schedule();
      });
    }, intervalMs);
  }

  async function read() {
    if (!ready) return;
    await ready;
    const rows = await eventsAfter(db, cursor, { exclude: [...sent] });
    for (const row of rows) {
      sent.add(row.id);
      for (const sub of subs) sub.send(row);
    }
    advance();
  }

  /** Move the cursor over sent ids, wait at a gap, and give up on gaps that are too old. */
  function advance() {
    const highest = Math.max(cursor, ...sent);
    const t = now();
    while (cursor < highest) {
      const next = cursor + 1;
      if (sent.has(next)) {
        sent.delete(next);
        gaps.delete(next); // it was a gap, and it showed up
      } else {
        const since = gaps.get(next);
        if (since === undefined) gaps.set(next, t);
        // Any gap beyond this one is newer, so stop at the first one still being waited for.
        if (since === undefined || t - since < gapTimeoutMs) {
          for (let id = next + 1; id < highest; id++) if (!sent.has(id) && !gaps.has(id)) gaps.set(id, t);
          return;
        }
        gaps.delete(next); // waited long enough: a rollback
      }
      cursor = next;
    }
  }

  function poll(): Promise<void> {
    // One read at a time: a slow query never overlaps the next one.
    polling ??= read()
      .catch(onError)
      .finally(() => {
        polling = null;
      });
    return polling;
  }

  return {
    subscribe(sub) {
      if (closed) {
        sub.close();
        return () => {};
      }
      subs.add(sub);
      if (subs.size === 1) start();
      return () => {
        subs.delete(sub);
        if (subs.size === 0) stop();
      };
    },
    poll,
    close() {
      closed = true;
      stop();
      for (const sub of subs) sub.close();
      subs.clear();
    },
    get subscribers() {
      return subs.size;
    },
    heartbeatMs: opts.heartbeatMs ?? HEARTBEAT_MS,
  };
}

/** At most this many missed events are replayed on a reconnect; past that the browser reloads instead. */
export const REPLAY_LIMIT = 1000;

const toMessage = (e: FeedEvent) => ({
  id: String(e.id),
  event: e.type,
  data: JSON.stringify({ runId: e.runId, ts: e.ts, ...e.data }),
});

/** The Last-Event-ID header the browser sends when it reconnects: a row id, or nothing. */
export function parseLastEventId(header: string | undefined): number | undefined {
  return header && /^\d{1,15}$/.test(header) ? Number(header) : undefined;
}

/**
 * GET /api/events: every new run_events row as a server-sent event.
 *
 * On a reconnect (Last-Event-ID) the stream signs up for live events FIRST and holds them,
 * then replays what was missed from the table, then sends the held ones it hasn't already
 * replayed. Replaying first would lose rows saved between the replay and the sign-up.
 */
export function streamEvents(c: Context, db: Db, hub: EventHub) {
  const lastId = parseLastEventId(c.req.header("Last-Event-ID"));
  return streamSSE(c, async (stream) => {
    let held: FeedEvent[] | null = [];
    let ended!: () => void;
    const end = new Promise<void>((resolve) => (ended = resolve));
    // Writes go out one after another, in the order they were sent.
    let queue = Promise.resolve();
    const write = (e: FeedEvent) => {
      queue = queue.then(() => stream.writeSSE(toMessage(e)));
    };

    // Ids already sent by the replay: the hub may still send them live (it hadn't read them yet).
    const replayed = new Set<number>();
    const unsubscribe = hub.subscribe({
      send: (e) => {
        if (held) held.push(e);
        else if (!replayed.has(e.id)) write(e);
      },
      close: ended,
    });
    stream.onAbort(ended);
    const heartbeat = setInterval(() => {
      queue = queue.then(() => stream.write(": ping\n\n").then(() => {}));
    }, hub.heartbeatMs);

    try {
      if (lastId !== undefined) {
        const missed = await eventsAfter(db, lastId, { limit: REPLAY_LIMIT });
        if (missed.length === REPLAY_LIMIT) {
          // Too far behind to catch up event by event: tell the browser to reload its state.
          queue = queue.then(() => stream.writeSSE({ event: "reset", data: "{}" }));
        } else {
          for (const e of missed) {
            replayed.add(e.id);
            write(e);
          }
        }
      }
      const pending = held;
      held = null;
      for (const e of pending) if (!replayed.has(e.id)) write(e);
      await end;
    } finally {
      clearInterval(heartbeat);
      unsubscribe();
      await queue.catch(() => {});
    }
  });
}
