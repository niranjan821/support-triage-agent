// @vitest-environment jsdom
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalsPanel } from "./components/approvals/ApprovalsPanel";
import { ChatPanel } from "./components/chat/ChatPanel";
import { RunDrawer } from "./components/run/RunDrawer";
import type { RunDetail, RunEvent } from "./lib/api";
import { describeEvent, formatDuration, runStats, toolChips } from "./lib/runs";
import { approval, fakeApi, FakeEventSource, renderWithProviders } from "./test/helpers";

const T0 = "2026-12-18T10:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
let eventId = 0;
const ev = (type: string, data: Record<string, unknown>, ms = 0): RunEvent => ({ id: ++eventId, type, data, ts: at(ms) });

function run(over: Partial<RunDetail> & Pick<RunDetail, "id">): RunDetail {
  return {
    task: "Triage support case CASE-1004.",
    mode: "full",
    status: "done",
    step: 1,
    totalTokens: 0,
    suspectedInjection: false,
    answer: null,
    error: null,
    createdAt: T0,
    updatedAt: T0,
    promptVersion: "a1b2c3",
    toolsOffered: ["get_case", "search_knowledge_base", "send_reply"],
    toolCalls: [],
    attempts: 1,
    lastError: null,
    approvals: [],
    events: [],
    ...over,
  };
}

const DONE = run({
  id: "run_done",
  task: "Triage CASE-1004",
  step: 4,
  totalTokens: 6200,
  answer: "Priority P2, category Billing. Replied with the QuickBooks steps [KB-003].",
  toolCalls: [{ tool: "get_case", args: { case_id: "CASE-1004" }, write: false, approval: "auto", result: '{"id":"CASE-1004"}' }],
  events: [
    ev("run_start", { mode: "full", model: "gemini" }),
    ev("model_call", { step: 1, model: "gemini", inputTokens: 900, outputTokens: 100, ms: 1200, text: "Looking up the case first." }, 1200),
    ev("tool_call", { step: 1, tool: "get_case", args: {}, write: false, approval: "auto", ok: true }, 1500),
    ev("run_end", { status: "done", steps: 4, totalTokens: 6200, ms: 14000 }, 14000),
  ],
});

const PENDING_REPLY = approval({ runId: "run_wait", step: 2, tool: "send_reply" });
const WAITING = run({
  id: "run_wait",
  task: "Triage CASE-1002",
  status: "awaiting_approval",
  step: 2,
  totalTokens: 2100,
  approvals: [PENDING_REPLY],
  events: [
    ev("model_call", { step: 1, text: "Looking up the case and the SSO article." }),
    ev("tool_call", { step: 1, tool: "get_case", approval: "auto", ok: true }),
    ev("tool_call", { step: 1, tool: "search_knowledge_base", approval: "auto", ok: false }),
    ev("writes_held", { step: 2, tools: ["update_case"] }),
  ],
});

const READONLY = run({ id: "run_ro", mode: "readonly", status: "running", task: "What does KB-003 say?", events: [] });

/** The API with these runs (newest first, as the server sends them). */
function api(runs: RunDetail[]) {
  let list = runs;
  const fake = fakeApi({
    "GET /api/runs?limit=10": () => ({ body: { runs: list } }),
    "GET /api/approvals": () => ({ body: { approvals: list.flatMap((r) => r.approvals.filter((a) => a.status === "pending")) } }),
    "GET /api/settings/approval-expiry": () => ({ body: { seconds: 86400 } }),
  });
  const route = (r: RunDetail) => (fake.routes[`GET /api/runs/${r.id}`] = () => ({ body: r }));
  runs.forEach(route);
  return {
    ...fake,
    /** Change what the API says: a new list, and each run's detail. */
    set(next: RunDetail[]) {
      list = next;
      next.forEach(route);
    },
    gets: (path: string) => fake.calls.filter((c) => c.method === "GET" && c.path === path).length,
  };
}

const card = (id: string) => screen.findByRole("article", { name: `Run ${id}` });

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn(); // not in jsdom
});

describe("chat feed", () => {
  it("shows the latest runs oldest first: the task, the status, the answer and the tool calls", async () => {
    api([READONLY, DONE]);
    renderWithProviders(<ChatPanel />);

    const done = await card("run_done");
    expect(within(done).getByText("Triage CASE-1004")).toBeInTheDocument();
    expect(within(done).getByText("Done")).toBeInTheDocument();
    expect(await within(done).findByText("4 steps · 6.2k tokens · 14s")).toBeInTheDocument();
    expect(within(done).getByText(/Replied with the QuickBooks steps/)).toBeInTheDocument();
    expect(within(done).getByText("✓ get_case")).toBeInTheDocument();
    expect(within(done).queryByText("Looking up the case first.")).not.toBeInTheDocument(); // the answer replaces it

    const ro = await card("run_ro");
    expect(within(ro).getByText("read-only")).toBeInTheDocument();
    expect(within(ro).getByText("Working")).toBeInTheDocument();

    const articles = screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"));
    expect(articles).toEqual(["Run run_done", "Run run_ro"]);
  });

  it("shows a paused run's thinking, its held write, and a Review that goes to the approval", async () => {
    api([WAITING]);
    renderWithProviders(
      <>
        <ApprovalsPanel />
        <ChatPanel />
      </>,
    );

    const paused = await card("run_wait");
    expect(await within(paused).findByText("Waiting for you")).toBeInTheDocument();
    expect(within(paused).getByText("Looking up the case and the SSO article.")).toBeInTheDocument();
    expect(within(paused).getByText("✗ search_knowledge_base")).toBeInTheDocument();
    expect(within(paused).getByText("held · update_case")).toBeInTheDocument();
    expect(within(paused).getByText(/Paused for an approval/)).toHaveTextContent("Paused for an approval: send_reply");

    const group = await screen.findByRole("region", { name: "CASE-1002, step 2" });
    await userEvent.setup().click(within(paused).getByRole("button", { name: "Review" }));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(group).toContainElement(document.activeElement as HTMLElement);
  });

  it("starts a run with the message, read-only if ticked, and clears the input", async () => {
    const fake = api([DONE]);
    fake.routes["POST /api/runs"] = (body) => ({ status: 202, body: { run: run({ id: "run_new", ...(body as object) }) } });
    const user = userEvent.setup();
    renderWithProviders(<ChatPanel />);
    await card("run_done");

    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText("Message"), "Triage CASE-1007");
    await user.click(screen.getByLabelText(/Read-only/));
    await user.click(send);

    await waitFor(() => expect(fake.posts()).toHaveLength(1));
    expect(fake.posts()[0]).toMatchObject({ path: "/api/runs", body: { task: "Triage CASE-1007", readonly: true } });
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue(""));
    await waitFor(() => expect(fake.gets("/api/runs?limit=10")).toBe(2)); // the feed reloads
  });

  it("says why a run couldn't start, and keeps the message", async () => {
    const fake = api([]);
    fake.routes["POST /api/runs"] = () => ({ status: 400, body: { error: "task: Too big" } });
    const user = userEvent.setup();
    renderWithProviders(<ChatPanel />);
    expect(await screen.findByText(/No runs yet/)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Message"), "Triage CASE-1007{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't start the run: task: Too big");
    expect(screen.getByLabelText("Message")).toHaveValue("Triage CASE-1007");
  });

  it("follows runs live: a new run joins the feed, and a tool call shows up on its card", async () => {
    const fake = api([DONE]);
    renderWithProviders(<ChatPanel />);
    await card("run_done");
    const source = FakeEventSource.last!;
    act(() => source.open());

    const fresh = run({ id: "run_cli", task: "Triage CASE-1001", status: "running", events: [] });
    fake.set([fresh, DONE]);
    act(() => source.emit("run_start", 100, { runId: "run_cli", ts: T0, task: fresh.task }));
    const live = await card("run_cli");

    fake.set([{ ...fresh, events: [ev("tool_call", { step: 1, tool: "get_case", approval: "auto", ok: true })] }, DONE]);
    act(() => source.emit("tool_call", 101, { runId: "run_cli", ts: T0, tool: "get_case" }));
    expect(await within(live).findByText("✓ get_case")).toBeInTheDocument();
    expect(fake.gets("/api/runs/run_done")).toBe(1); // other runs aren't reloaded
  });
});

describe("run drawer", () => {
  it("opens from the feed with the answer, the tool calls and the timeline, and puts the run in the URL", async () => {
    api([DONE]);
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <ChatPanel />
        <RunDrawer />
      </>,
    );

    await user.click(await screen.findByRole("button", { name: "Open run run_done" }));
    const drawer = await screen.findByRole("dialog", { name: "Triage CASE-1004" });
    expect(window.location.search).toBe("?run=run_done");

    const answer = within(drawer).getByRole("region", { name: "Answer" });
    expect(answer).toHaveTextContent("Priority P2, category Billing.");
    const calls = within(drawer).getByRole("region", { name: "Tool calls" });
    await user.click(within(calls).getByText("get_case"));
    expect(within(calls).getByText('{"id":"CASE-1004"}')).toBeVisible();
    const timeline = within(drawer).getByRole("region", { name: "Timeline" });
    expect(within(timeline).getByText("Looking up the case first.")).toBeInTheDocument();
    expect(within(timeline).getByText("+14s")).toBeInTheDocument();

    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(window.location.search).toBe("");
  });

  it("opens from a link, and shows who decided each approval and why", async () => {
    const decided = run({
      ...WAITING,
      status: "done",
      approvals: [{ ...PENDING_REPLY, status: "rejected", decidedBy: "alice", reason: "Wrong customer name" }],
    });
    api([decided]);
    window.history.replaceState(null, "", "/?run=run_wait");
    renderWithProviders(<RunDrawer />);

    const drawer = await screen.findByRole("dialog", { name: "Triage CASE-1002" });
    const approvals = await within(drawer).findByRole("region", { name: "Approvals" });
    expect(within(approvals).getByText("rejected")).toBeInTheDocument();
    expect(within(approvals).getByText("by alice")).toBeInTheDocument();
    expect(within(approvals).getByText("“Wrong customer name”")).toBeInTheDocument();
  });

  it("opens from an approval group", async () => {
    api([WAITING]);
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <ApprovalsPanel />
        <RunDrawer />
      </>,
    );
    await user.click(await screen.findByRole("button", { name: "Open run run_wait" }));
    expect(await screen.findByRole("dialog", { name: "Triage CASE-1002" })).toBeInTheDocument();
  });

  it("says so when the linked run doesn't exist", async () => {
    api([]);
    window.history.replaceState(null, "", "/?run=run_gone");
    renderWithProviders(<RunDrawer />);
    expect(await screen.findByRole("alert")).toHaveTextContent("There's no run with this id.");
  });
});

describe("answers", () => {
  it("are shown as Markdown, with any HTML in them left out", async () => {
    const answer = [
      "### Summary for CASE-1004",
      "- **Priority**: P2 [KB-004]",
      '<img src="x" onerror="alert(1)"><script>alert(2)</script>',
      "[click](javascript:alert(3))",
    ].join("\n\n");
    api([run({ id: "run_md", answer })]);
    const { container } = renderWithProviders(<ChatPanel />);

    const done = await card("run_md");
    expect(within(done).getByRole("heading", { name: "Summary for CASE-1004" })).toBeInTheDocument();
    expect(within(done).getByText("Priority", { selector: "strong" })).toBeInTheDocument();
    expect(within(done).getByRole("listitem")).toHaveTextContent("Priority: P2 [KB-004]");
    expect(container.querySelector("img, script")).toBeNull();
    expect(within(done).getByText("click").closest("a")?.getAttribute("href") ?? "").not.toMatch(/javascript/i);
  });
});

describe("how a run reads", () => {
  it("names each tool call by what happened to it", () => {
    const chips = toolChips([
      ev("tool_call", { tool: "get_case", approval: "auto", ok: true }),
      ev("tool_call", { tool: "send_reply", approval: "approved", ok: true }),
      ev("tool_call", { tool: "escalate_case", approval: "rejected" }),
      ev("tool_call", { tool: "update_case", approval: "skipped" }),
      ev("tool_call", { tool: "search_knowledge_base", approval: "auto", ok: false }),
      ev("model_call", { text: "not a tool" }),
    ]);
    expect(chips.map((c) => c.label)).toEqual([
      "✓ get_case",
      "✓ send_reply · approved",
      "rejected · escalate_case",
      "skipped · update_case",
      "✗ search_knowledge_base",
    ]);
  });

  it("sums a run up, and describes events like npm run show", () => {
    expect(runStats(DONE)).toBe("4 steps · 6.2k tokens · 14s");
    expect(runStats(run({ id: "r", status: "running", step: 3, totalTokens: 950 }))).toBe("step 3 · 950 tokens");
    expect(runStats(run({ id: "r", status: "queued", step: 0 }))).toBe("starting");
    expect(formatDuration(125_000)).toBe("2m 05s");
    expect(describeEvent(ev("approval_decided", { tool: "send_reply", decision: "rejected", by: "bob", reason: "too long" }))).toBe(
      'send_reply rejected by bob: "too long"',
    );
  });
});
