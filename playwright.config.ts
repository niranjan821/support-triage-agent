// The end-to-end test (tests/e2e/): npm run e2e builds the web app, then this starts the fake-backed server
// and drives the page in Chromium. PLAYWRIGHT_CHANNEL=msedge (or chrome) uses an installed browser instead of
// downloading one (npx playwright install chromium).
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const port = 8799;

export default defineConfig({
  testDir: "tests/e2e",
  forbidOnly: !!process.env.CI,
  retries: 0, // a flaky test should show, not pass on its second try
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    channel: process.env.PLAYWRIGHT_CHANNEL,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "tsx --no-warnings tests/e2e/server.ts",
    url: `http://localhost:${port}/api/health`,
    env: { PORT: String(port), AUDIT_PATH: path.join(os.tmpdir(), "triage-e2e-audit.jsonl") }, // keep fake runs out of logs/
    reuseExistingServer: false, // always a fresh, empty database
  },
});
