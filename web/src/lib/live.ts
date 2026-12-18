// The live connection: one EventSource on /api/events for the whole page.
//
// Events don't carry state into the page. Each one says what changed, and the matching
// TanStack Query data is reloaded from the REST routes: the server stays the source of truth,
// and a missed event costs a reload, never a wrong screen.
import { keys } from "./api";

/** Every event type the server sends (run_events.type). Named SSE events need a listener each. */
export const EVENT_TYPES = [
  "run_start",
  "run_claimed",
  "model_call",
  "tool_call",
  "approval_requested",
  "approval_decided",
  "approval_expired",
  "run_paused",
  "run_resumed",
  "writes_held",
  "guardrail",
  "run_end",
] as const;

export interface LiveEvent {
  id: number;
  type: string;
  runId: string;
  ts: string;
  data: Record<string, unknown>;
}

/** Which cached data an event makes stale. */
export function staleKeys(event: Pick<LiveEvent, "type" | "runId">): (readonly unknown[])[] {
  const run = keys.run(event.runId);
  if (event.type.startsWith("approval_") || event.type === "run_paused" || event.type === "run_resumed") {
    return [keys.approvals, run];
  }
  // A new run joins the chat feed.
  if (event.type === "run_start") return [keys.runs, run];
  return [run];
}

export type LiveStatus = "connecting" | "live" | "reconnecting";

export interface LiveFeedOptions {
  /** Makes the EventSource (tests pass a fake). */
  open?: (url: string) => EventSource;
  /** Called for each new event, once. */
  onEvent: (event: LiveEvent) => void;
  /** The stream can't say what was missed (a `reset`, or a fresh connection after a failure): reload everything. */
  onReset: () => void;
  onStatus: (status: LiveStatus) => void;
  /** How long to wait before opening a new connection after the browser gave up on one. */
  retryMs?: number;
}

/** EventSource.CLOSED: the browser has given up on this connection. */
const CLOSED = 2;

/** How many event ids to remember for dropping repeats. Repeats are only ever recent. */
const SEEN_LIMIT = 2000;

/**
 * Connects and keeps the connection up. The browser reconnects by itself after a dropped
 * connection (sending Last-Event-ID, so the server replays what was missed). If the server
 * refuses (the browser then stops trying), this opens a new one after `retryMs`; that one
 * starts from now, so everything is reloaded.
 */
export function connectLive(opts: LiveFeedOptions): () => void {
  const open = opts.open ?? ((url) => new EventSource(url));
  const retryMs = opts.retryMs ?? 3000;
  const seen = new Set<number>();
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const handle = (e: MessageEvent<string>) => {
    const id = Number(e.lastEventId);
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as number);
    const { runId, ts, ...data } = JSON.parse(e.data) as { runId: string; ts: string } & Record<string, unknown>;
    opts.onEvent({ id, type: e.type, runId, ts, data });
  };

  function start(fresh: boolean) {
    const s = open("/api/events");
    source = s;
    let reloaded = false;
    s.onopen = () => {
      opts.onStatus("live");
      // A new connection (not the browser's own reconnect) starts from now: reload what we have.
      if (fresh && !reloaded) {
        reloaded = true;
        opts.onReset();
      }
    };
    s.onerror = () => {
      if (closed) return;
      opts.onStatus("reconnecting");
      if (s.readyState === CLOSED) {
        retry = setTimeout(() => start(true), retryMs);
      }
    };
    for (const type of EVENT_TYPES) s.addEventListener(type, handle as EventListener);
    s.addEventListener("reset", () => opts.onReset());
  }

  opts.onStatus("connecting");
  start(false);
  return () => {
    closed = true;
    clearTimeout(retry);
    source?.close();
  };
}
