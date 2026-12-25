// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { connectLive, staleKeys, type LiveEvent } from "./lib/live";
import { FakeEventSource, openFake } from "./test/helpers";

function connect() {
  const events: LiveEvent[] = [];
  const statuses: string[] = [];
  const onReset = vi.fn();
  const stop = connectLive({ open: openFake, onEvent: (e) => events.push(e), onReset, onStatus: (s) => statuses.push(s), retryMs: 10 });
  return { events, statuses, onReset, stop, source: FakeEventSource.last! };
}

describe("live feed", () => {
  it("passes each event on once, with its run", () => {
    const { events, source } = connect();
    source.open();
    source.emit("tool_call", 5, { runId: "run_A", ts: "t", tool: "get_case" });
    source.emit("tool_call", 5, { runId: "run_A", ts: "t", tool: "get_case" }); // a repeat (replayed after a reconnect)
    source.emit("run_end", 4, { runId: "run_A", ts: "t", status: "done" }); // lower id, committed later: still new
    expect(events.map((e) => [e.id, e.type, e.runId])).toEqual([
      [5, "tool_call", "run_A"],
      [4, "run_end", "run_A"],
    ]);
    expect(events[0].data).toEqual({ tool: "get_case" });
  });

  it("reports the connection, and reloads everything on a reset", () => {
    const { statuses, onReset, source } = connect();
    source.open();
    source.fail(); // the browser reconnects by itself, with Last-Event-ID: nothing to reload
    source.open();
    expect(statuses).toEqual(["connecting", "live", "reconnecting", "live"]);
    expect(onReset).not.toHaveBeenCalled();
    source.emit("reset", 0);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("opens a new connection when the browser gives up, and reloads once it's up", async () => {
    const { onReset, source, stop } = connect();
    source.open();
    source.fail(true);
    await vi.waitFor(() => expect(FakeEventSource.last).not.toBe(source));
    const next = FakeEventSource.last!;
    expect(onReset).not.toHaveBeenCalled();
    next.open();
    expect(onReset).toHaveBeenCalledTimes(1);
    stop();
    expect(next.closed).toBe(true);
  });

  it("knows what each event makes stale", () => {
    expect(staleKeys({ type: "approval_requested", runId: "run_A" })).toEqual([["approvals"], ["run", "run_A"]]);
    expect(staleKeys({ type: "run_paused", runId: "run_A" })).toEqual([["approvals"], ["run", "run_A"]]);
    expect(staleKeys({ type: "tool_call", runId: "run_A" })).toEqual([["run", "run_A"]]);
    expect(staleKeys({ type: "run_start", runId: "run_A" })).toEqual([["runs"], ["run", "run_A"]]); // joins the chat feed
  });
});
