// npm run serve: the API server, and the web app if it has been built. PORT defaults to 8787.
//
// One process does what the deployed system splits up:
// - the API, which starts runs and records decisions
// - a scheduler that advances runs in the background (Cloud Tasks when deployed)
// - the worker loop: expire approvals and pick up stuck runs (Cloud Scheduler when deployed)
// Gemini and the MCP server are connected once, at startup, and shared by every run.
import "../env.js";
import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { connectAgent } from "../agent/connect.js";
import { startWorker, WORKER_INTERVAL_SECONDS } from "../cli/worker.js";
import { DbBusyError, openDb } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { localScheduler } from "../runs/schedule.js";
import { createApp } from "./app.js";
import { createEventHub } from "./events.js";

const port = Number(process.env.PORT ?? 8787);
const log = (text: string) => console.log(`[server] ${text}`);

const db = await openDb().catch((err) => {
  if (!(err instanceof DbBusyError)) throw err;
  console.error(err.message);
  process.exit(1);
});
await migrate(db);
const conn = await connectAgent();

const scheduler = localScheduler(
  db,
  conn.deps,
  (runId, err) => console.error(`[server] run ${runId} failed (the worker retries it):`, err instanceof Error ? err.message : err),
  (runId, run) => log(run ? `${runId}: ${run.status} at step ${run.step}` : `${runId}: another runner has it`),
);
const worker = startWorker({ db, out: log }, conn.deps, { intervalMs: WORKER_INTERVAL_SECONDS * 1000, scheduler });
const events = createEventHub(db);
// The built web app, if there is one (npm run build). In dev, Vite serves it instead.
const webDir = existsSync("dist/web/index.html") ? "dist/web" : undefined;
const app = createApp({ db, deps: conn.deps, schedule: scheduler.scheduleAdvance, events, webDir });

const server = serve({ fetch: app.fetch, port }, (info) => {
  log(`listening on http://localhost:${info.port} (${db.engine}, worker every ${WORKER_INTERVAL_SECONDS}s)`);
  log(webDir ? `web app: http://localhost:${info.port}` : "no web app built: npm run dev for the page, or npm run build");
});

// Stop taking requests and new work, let runs in progress reach their next save, then close.
// A second signal stops at once: the lease runs out and the next process carries on.
let stopping = false;
const stop = () => {
  if (stopping) process.exit(130);
  stopping = true;
  log("stopping: finishing the runs in progress (Ctrl+C again to stop now)");
  events.close(); // open streams never end on their own, and server.close() waits for them
  server.close();
  void worker
    .stop()
    .then(() => conn.close())
    .then(() => db.close())
    .then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop); // Cloud Run sends SIGTERM before stopping an instance
