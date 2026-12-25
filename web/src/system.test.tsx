// @vitest-environment jsdom
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it } from "vitest";
import { App } from "./App";
import { RunDrawer } from "./components/run/RunDrawer";
import { SystemCanvas } from "./components/system/SystemCanvas";
import type { RunDetail, RunEvent, RunSummary } from "./lib/api";
import { useFlashes } from "./lib/flashes";
import {
  followedRunId,
  followingText,
  LAYOUT_KEY,
  linesFor,
  loadLayout,
  partsOn,
  partViews,
  saveLayout,
} from "./lib/system";
import { approval, fakeApi, FakeEventSource, renderWithProviders } from "./test/helpers";

beforeAll(() => {
  // React Flow measures its boxes; jsdom has no layout, so give it a do-nothing observer.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

let eventId = 0;
const ev = (type: string, data: Record<string, unknown> = {}): RunEvent => ({ id: ++eventId, type, data, ts: "2026-12-21T10:00:00.000Z" });

function run(over: Partial<RunDetail> & Pick<RunDetail, "id">): RunDetail {
  return {
    task: "Triage CASE-1004",
    mode: "full",
    status: "done",
    step: 3,
    totalTokens: 2900,
    suspectedInjection: false,
    answer: null,
    error: null,
    createdAt: "2026-12-21T10:00:00.000Z",
    updatedAt: "2026-12-21T10:00:00.000Z",
    promptVersion: "a1b2c3",
    toolsOffered: ["get_case", "get_account", "search_knowledge_base", "update_case", "send_reply", "escalate_case", "list_open_cases", "search_accounts"],
    toolCalls: [],
    attempts: 1,
    lastError: null,
    approvals: [],
    events: [],
    ...over,
  };
}
const summary = (r: RunDetail): RunSummary => ({ ...r });

describe("which lines an event uses", () => {
  it("follows the event to the part it touched, and always saves to run state", () => {
    expect(linesFor(ev("run_start"))).toEqual(["agent-state", "lead-agent"]);
    expect(linesFor(ev("model_call"))).toEqual(["agent-state", "agent-gemini"]);
    expect(linesFor(ev("tool_call", { tool: "get_case" }))).toEqual(["agent-state", "agent-mcp", "mcp-crm"]);
    expect(linesFor(ev("tool_call", { tool: "search_knowledge_base" }))).toEqual(["agent-state", "agent-mcp", "mcp-kb"]);
    expect(linesFor(ev("tool_call", { tool: "send_reply", approval: "approved" }))).toEqual(["agent-state", "agent-mcp", "mcp-crm"]);
    for (const type of ["approval_requested", "writes_held", "run_paused", "approval_decided", "approval_expired", "run_resumed"])
      expect(linesFor(ev(type))).toEqual(["agent-state", "agent-human"]);
    expect(linesFor(ev("run_claimed"))).toEqual(["agent-state"]);
  });

  it("lights the parts at both ends of a line", () => {
    expect([...partsOn(["agent-mcp", "mcp-kb"])].sort()).toEqual(["agent", "kb", "mcp"]);
  });
});

describe("which run the canvas follows", () => {
  const done = summary(run({ id: "run_done" }));
  const working = summary(run({ id: "run_working", status: "running" }));
  const waiting = summary(run({ id: "run_waiting", status: "awaiting_approval" }));

  it("the run open in the drawer, else the newest one still going, else the newest", () => {
    expect(followedRunId([done, working, waiting], "run_old")).toBe("run_old");
    expect(followedRunId([done, working, waiting], null)).toBe("run_working");
    expect(followedRunId([done, waiting], null)).toBe("run_waiting");
    expect(followedRunId([done], null)).toBe("run_done");
    expect(followedRunId([], null)).toBeNull();
  });
});

describe("what the boxes say", () => {
  it("counts the followed run's calls, and what's waiting everywhere", () => {
    const r = run({
      id: "run_A",
      status: "awaiting_approval",
      step: 2,
      approvals: [approval({ runId: "run_A" }), approval({ runId: "run_A", tool: "escalate_case" })],
      events: [ev("model_call"), ev("tool_call"), ev("model_call"), ev("tool_call"), ev("tool_call")],
    });
    const views = partViews(r, [approval(), approval(), approval()]);
    expect(views.agent).toEqual({ detail: "paused · step 2", tone: "human" });
    expect(views.gemini.detail).toBe("2 calls · 2.9k tokens");
    expect(views.mcp.detail).toBe("8 tools · 3 calls");
    expect(views.human).toEqual({ detail: "3 waiting", tone: "human" });
    expect(followingText(r)).toBe("paused at step 2, waiting for 2 approvals");
  });

  it("says what the agent loop is doing at each stage", () => {
    expect(partViews(undefined, []).agent).toEqual({ detail: "idle", tone: "idle" });
    expect(partViews(run({ id: "r", status: "running", step: 0 }), []).agent).toEqual({ detail: "starting", tone: "live" });
    expect(partViews(run({ id: "r", status: "running", step: 4 }), []).agent).toEqual({ detail: "working · step 4", tone: "live" });
    expect(partViews(run({ id: "r", status: "step_limit", step: 12 }), []).agent.detail).toBe("step limit · 12 steps");
    expect(partViews(run({ id: "r" }), []).human).toEqual({ detail: "none waiting", tone: "idle" });
    expect(followingText(run({ id: "r", status: "failed" }))).toBe("finished: failed");
  });
});

describe("the saved layout", () => {
  it("keeps dragged positions, and ignores anything it can't use", () => {
    saveLayout([{ id: "gemini", position: { x: 12.4, y: 300.6 } }]);
    expect(loadLayout()).toEqual({ gemini: { x: 12, y: 301 } });

    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ gemini: { x: 1, y: 2 }, nope: { x: 1, y: 2 }, crm: { x: "a" } }));
    expect(loadLayout()).toEqual({ gemini: { x: 1, y: 2 } });
    localStorage.setItem(LAYOUT_KEY, "{not json");
    expect(loadLayout()).toEqual({});
  });
});

/** Shows which lines are lit for a run, as text. */
function Lit({ runId, ms }: { runId: string; ms: number }) {
  return <p data-testid="lit">{[...useFlashes(runId, ms)].sort().join(" ")}</p>;
}

describe("flashes", () => {
  it("light the lines an event of the followed run used, for a moment", async () => {
    fakeApi({});
    renderWithProviders(<Lit runId="run_A" ms={150} />);
    const source = FakeEventSource.last!;
    act(() => source.open());
    const lit = screen.getByTestId("lit");

    act(() => source.emit("tool_call", 1, { runId: "run_B", ts: "t", tool: "get_case" })); // another run
    expect(lit).toHaveTextContent(/^$/);

    act(() => source.emit("tool_call", 2, { runId: "run_A", ts: "t", tool: "search_knowledge_base" }));
    expect(lit).toHaveTextContent(/^agent-mcp agent-state mcp-kb$/);
    act(() => source.fail()); // the connection status changes (the page re-renders): still lit
    expect(lit).toHaveTextContent(/^agent-mcp agent-state mcp-kb$/);
    await waitFor(() => expect(lit).toHaveTextContent(/^$/));
  });

  it("keep a line lit until the last of overlapping events ends", async () => {
    fakeApi({});
    renderWithProviders(<Lit runId="run_A" ms={200} />);
    const source = FakeEventSource.last!;
    act(() => source.open());
    const lit = screen.getByTestId("lit");

    act(() => source.emit("model_call", 1, { runId: "run_A", ts: "t" }));
    await new Promise((r) => setTimeout(r, 120));
    act(() => source.emit("tool_call", 2, { runId: "run_A", ts: "t", tool: "get_case" }));
    expect(lit).toHaveTextContent(/^agent-gemini agent-mcp agent-state mcp-crm$/);
    // The model call's flash ends; run state, which the tool call also used, stays lit.
    await waitFor(() => expect(lit).toHaveTextContent(/^agent-mcp agent-state mcp-crm$/));
    await waitFor(() => expect(lit).toHaveTextContent(/^$/));
  });
});

describe("system canvas", () => {
  const WAITING = run({
    id: "run_wait",
    status: "awaiting_approval",
    step: 2,
    approvals: [approval({ runId: "run_wait" })],
    events: [ev("model_call"), ev("tool_call", { tool: "get_case" })],
  });
  const api = (runs: RunDetail[]) =>
    fakeApi({
      "GET /api/runs?limit=10": () => ({ body: { runs: runs.map(summary) } }),
      "GET /api/approvals": () => ({ body: { approvals: runs.flatMap((r) => r.approvals) } }),
      ...Object.fromEntries(runs.map((r) => [`GET /api/runs/${r.id}`, () => ({ body: r })])),
    });

  it("follows the active run and says what each part is doing", async () => {
    api([run({ id: "run_old" }), WAITING]);
    renderWithProviders(<SystemCanvas />);
    const system = screen.getByRole("region", { name: "System" });
    expect(await within(system).findByText(/paused at step 2, waiting for an approval/)).toBeInTheDocument();
    expect(within(system).getByRole("button", { name: "run_wait" })).toBeInTheDocument();

    const parts = within(system).getByRole("list", { name: "Parts of the system" });
    expect(parts).toHaveTextContent("Agent loop: paused · step 2");
    expect(parts).toHaveTextContent("Gemini: 1 call · 2.9k tokens");
    expect(parts).toHaveTextContent("Human approval: 1 waiting");
  });

  it("says which parts are in use as the run's events arrive", async () => {
    api([WAITING]);
    renderWithProviders(<SystemCanvas />);
    const parts = await screen.findByRole("list", { name: "Parts of the system" });
    await screen.findByText(/paused at step 2/);
    const source = FakeEventSource.last!;
    act(() => source.open());
    act(() => source.emit("tool_call", 50, { runId: "run_wait", ts: "t", tool: "search_knowledge_base" }));
    expect(within(parts).getByText(/^Help center/)).toHaveTextContent("(in use now)");
    expect(within(parts).getByText(/^CRM/)).not.toHaveTextContent("(in use now)");
  });

  it("follows the run open in the drawer, and opens it from the header", async () => {
    api([run({ id: "run_old", status: "failed" }), WAITING]);
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/?run=run_old");
    renderWithProviders(
      <>
        <SystemCanvas />
        <RunDrawer />
      </>,
    );
    const system = screen.getByRole("region", { name: "System" });
    expect(await within(system).findByText(/finished: failed/)).toBeInTheDocument();

    await user.keyboard("{Escape}"); // close the drawer: back to the active run
    expect(await within(system).findByText(/paused at step 2/)).toBeInTheDocument();
    await user.click(within(system).getByRole("button", { name: "run_wait" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(window.location.search).toBe("?run=run_wait");
  });

  it("loads separately on the page, holding its place until then", async () => {
    api([WAITING]);
    renderWithProviders(<App />);
    expect(await screen.findByRole("list", { name: "Parts of the system" })).toBeInTheDocument();
    expect(screen.queryByText("Loading the diagram…")).not.toBeInTheDocument();
  });

  it("forgets the saved layout on Reset layout", async () => {
    api([]);
    saveLayout([{ id: "gemini", position: { x: 1, y: 2 } }]);
    const user = userEvent.setup();
    renderWithProviders(<SystemCanvas />);
    expect(await screen.findByText("No runs yet")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(localStorage.getItem(LAYOUT_KEY)).toBeNull();
  });
});
