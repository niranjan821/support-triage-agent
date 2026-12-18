// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ApprovalsPanel, groupByTurn } from "./components/approvals/ApprovalsPanel";
import type { Approval } from "./lib/api";
import { NAME_KEY } from "./lib/decider";
import { approval, fakeApi, FakeEventSource, renderWithProviders } from "./test/helpers";

const RUN = {
  id: "run_A",
  task: "Triage support case CASE-1002.",
  status: "awaiting_approval",
  step: 2,
  events: [{ id: 9, type: "writes_held", data: { step: 2, tools: ["update_case"] }, ts: "" }],
};

/** The API with these approvals waiting; decisions answer `decideReply`. */
function api(waiting: Approval[], decideReply: (body: unknown) => { status?: number; body: unknown } = () => ({ body: {} })) {
  let pending = waiting;
  const fake = fakeApi({
    "GET /api/approvals": () => ({ body: { approvals: pending } }),
    "GET /api/runs/run_A": () => ({ body: RUN }),
    "GET /api/runs/run_B": () => ({ body: { ...RUN, id: "run_B", task: "Triage support case CASE-1007.", events: [] } }),
    "GET /api/settings/approval-expiry": () => ({ body: { seconds: 86400 } }),
    "PUT /api/settings/approval-expiry": (body) => ({ body }),
  });
  for (const a of waiting) {
    fake.routes[`POST /api/approvals/${a.id}/decide`] = (body) => {
      const reply = decideReply(body);
      if ((reply.status ?? 200) === 200) pending = pending.filter((p) => p.id !== a.id);
      return reply;
    };
  }
  return { ...fake, setPending: (list: Approval[]) => (pending = list) };
}

const signIn = (name = "alice") => localStorage.setItem(NAME_KEY, name);

describe("approvals panel", () => {
  it("shows a turn's approvals together, with the held writes, the email and any warning", async () => {
    const reply = approval({ warnings: ["Possible prompt injection in the customer's message."] });
    const escalate = approval({ tool: "escalate_case", args: { case_id: "CASE-1002", team: "engineering", reason: "SSO loop" } });
    api([reply, escalate]);
    renderWithProviders(<ApprovalsPanel />);

    const group = await screen.findByRole("region", { name: "CASE-1002, step 2" });
    expect(within(group).getByText("2 decisions in this turn. The run resumes when both are decided.")).toBeInTheDocument();
    expect(await within(group).findByText("update_case")).toBeInTheDocument(); // held until then
    expect(within(group).getByText("Hi Maya, upload the new SAML certificate.")).toBeInTheDocument();
    expect(within(group).getByText("Possible prompt injection in the customer's message.")).toBeInTheDocument();
    expect(within(group).getByText("engineering")).toBeInTheDocument();
    expect(screen.getByText("2 waiting")).toBeInTheDocument();
  });

  it("asks who is deciding the first time only, then sends the name with each decision", async () => {
    const first = approval();
    const second = approval({ runId: "run_B", step: 3 });
    const fake = api([first, second]);
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);

    const [approveFirst] = await screen.findAllByRole("button", { name: "Approve" });
    await user.click(approveFirst);
    const dialog = await screen.findByRole("dialog", { name: "Who's deciding?" });
    await user.type(within(dialog).getByLabelText("Your name"), "alice");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.posts()).toHaveLength(1));
    expect(fake.posts()[0]).toMatchObject({ path: `/api/approvals/${first.id}/decide`, body: { decision: "approved", by: "alice" } });
    expect(localStorage.getItem(NAME_KEY)).toBe("alice");

    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(fake.posts()).toHaveLength(2));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fake.posts()[1].body).toMatchObject({ by: "alice" });
  });

  it("closing the name dialog decides nothing", async () => {
    const fake = api([approval()]);
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(fake.posts()).toEqual([]);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("rejects with a reason", async () => {
    signIn();
    const a = approval();
    const fake = api([a]);
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);

    await user.click(await screen.findByRole("button", { name: "Reject…" }));
    await user.type(screen.getByLabelText(/Why reject\?/), "Don't promise a refund.");
    await user.click(screen.getByRole("button", { name: "Send rejection" }));

    await waitFor(() => expect(fake.posts()).toHaveLength(1));
    expect(fake.posts()[0].body).toEqual({ decision: "rejected", reason: "Don't promise a refund.", by: "alice" });
    // The list is reloaded and the decided approval is gone.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send rejection" })).not.toBeInTheDocument());
    expect(screen.getByText(/Nothing waiting/)).toBeInTheDocument();
  });

  it("says who got there first (409) and reloads", async () => {
    signIn();
    const a = approval();
    const fake = api([a], () => ({ status: 409, body: { error: "already", approval: { ...a, status: "approved", decidedBy: "bob" } } }));
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);

    fake.setPending([]); // bob's decision is already saved
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("send_reply was already approved by bob.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Nothing waiting/)).toBeInTheDocument());
  });

  it("says when an approval expired before the decision (410)", async () => {
    signIn();
    api([approval()], () => ({ status: 410, body: { error: "expired" } }));
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("send_reply expired before anyone decided. The run continued without it.")).toBeInTheDocument();
  });

  it("keeps the card and says so when the server fails", async () => {
    signIn();
    api([approval()], () => ({ status: 500, body: { error: "Internal error" } }));
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save the decision. Try again.");
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("shows a new approval when the live stream says one was requested", async () => {
    const fake = api([]);
    renderWithProviders(<ApprovalsPanel />);
    expect(await screen.findByText(/Nothing waiting/)).toBeInTheDocument();

    fake.setPending([approval()]);
    FakeEventSource.last!.emit("approval_requested", 1, { runId: "run_A", tool: "send_reply" });
    expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
  });

  it("changes how long new approvals wait", async () => {
    const fake = api([]);
    const user = userEvent.setup();
    renderWithProviders(<ApprovalsPanel />);
    const select = await screen.findByLabelText("New approvals expire after");
    await waitFor(() => expect(select).toHaveValue("86400"));
    await user.selectOptions(select, "1 hour");
    await waitFor(() => expect(fake.posts()).toEqual([{ method: "PUT", path: "/api/settings/approval-expiry", body: { seconds: 3600 } }]));
    await waitFor(() => expect(select).toHaveValue("3600"));
  });
});

describe("groupByTurn", () => {
  it("groups by run and step, the soonest to expire first, calls in order", () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const a = approval({ runId: "run_A", step: 2, callIndex: 1 });
    const b = approval({ runId: "run_A", step: 2, callIndex: 0 });
    const c = approval({ runId: "run_B", step: 1, expiresAt: soon });
    const groups = groupByTurn([a, b, c]);
    expect(groups.map((g) => g.runId)).toEqual(["run_B", "run_A"]);
    expect(groups[1].approvals.map((x) => x.id)).toEqual([b.id, a.id]);
  });
});
