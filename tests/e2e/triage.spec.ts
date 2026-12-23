// End to end, in a real browser: the page, the API, the database and the agent loop together, with the fake
// model and tools (tests/e2e/server.ts). The one path that matters most: a run pauses for a person, the
// person approves, and the run finishes. npm run e2e.
import { expect, test } from "@playwright/test";

test("start a run from the chat, approve its reply, and watch it finish", async ({ page }) => {
  await page.goto("/");
  const chat = page.getByRole("complementary", { name: "Chat" });
  const approvals = page.getByRole("complementary", { name: "Approvals" });
  const system = page.getByRole("region", { name: "System" });
  await expect(approvals.getByText("Nothing waiting.")).toBeVisible();

  // Start it: the agent looks things up, then wants to email the customer, so the run pauses.
  await chat.getByRole("textbox").fill("Triage support case CASE-1004.");
  await chat.getByRole("button", { name: "Send" }).click();
  const run = chat.getByRole("article", { name: /^Run run_/ });
  await expect(run.getByText("Waiting for you")).toBeVisible();
  await expect(run.getByText("✓ get_case")).toBeVisible();

  // The reply waits in the approvals panel, with the exact text that would be sent.
  const reply = approvals.getByRole("article", { name: "send_reply waiting for a decision" });
  await expect(reply).toContainText("Reconnect QuickBooks under Settings → Integrations");
  await expect(approvals.getByRole("region", { name: "CASE-1004, step 2" })).toBeVisible();

  // The canvas follows the same run.
  const runId = (await run.getAttribute("aria-label"))!.replace("Run ", "");
  await expect(system).toContainText(`Following ${runId}`);

  // Approve. The first decision in a browser asks who is deciding; then the held priority change and the
  // reply run, and the agent reports back.
  await reply.getByRole("button", { name: "Approve" }).click();
  const who = page.getByRole("dialog", { name: "Who's deciding?" });
  await who.getByRole("textbox", { name: "Your name" }).fill("Maya");
  await who.getByRole("button", { name: "Save" }).click();
  await expect(run.getByText("Done")).toBeVisible();
  await expect(run).toContainText("Set CASE-1004 to P2 and sent the documented fix");
  await expect(run.getByText("✓ send_reply · approved")).toBeVisible();
  await expect(approvals.getByText("Nothing waiting.")).toBeVisible();

  // The drawer tells the whole story, and its link opens straight to it.
  await run.getByRole("button", { name: `Open run ${runId}` }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("Tool calls");
  await expect(drawer).toContainText("Maya"); // who approved is on the record
  await expect(page).toHaveURL(new RegExp(`\\?run=${runId}$`));
  await page.reload();
  await expect(page.getByRole("dialog")).toContainText("Set CASE-1004 to P2");
});
