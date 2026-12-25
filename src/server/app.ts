// The HTTP API: a thin layer over the same functions the CLI uses, so the rules live in one
// place. createApp() builds the app without opening a port: tests call app.request() directly.
// Design: docs/design/web-ui.md
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { startRun } from "../agent/agent.js";
import type { Db } from "../db/client.js";
import type { AdvanceDeps } from "../runs/advance.js";
import { decide, expireApprovals, getApproval, listApprovals } from "../runs/approvals.js";
import type { Schedule } from "../runs/schedule.js";
import { getApprovalExpiry, setApprovalExpiry } from "../runs/settings.js";
import { getRun, listEvents, listRuns } from "../runs/store.js";
import { RUN_STATUSES } from "../runs/types.js";
import { streamEvents, type EventHub } from "./events.js";
import { runDetail, runSummary } from "./views.js";

export interface ServerContext {
  db: Db;
  /** The model and tools new runs start with (Gemini + the MCP server for real, the fakes in tests). */
  deps: Pick<AdvanceDeps, "model" | "tools">;
  /** "Advance this run soon, somewhere": in this process for now, Cloud Tasks when deployed. */
  schedule: Schedule;
  /** Reads new run_events rows for the live stream (GET /api/events). */
  events: EventHub;
  /** The built web app (dist/web) to send for every path outside /api. Left out in dev: Vite serves it. */
  webDir?: string;
}

const APPROVAL_STATUSES = ["pending", "approved", "rejected", "expired"] as const;

const runsQuery = z.object({
  status: z.enum(RUN_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const approvalsQuery = z.object({
  status: z.enum(APPROVAL_STATUSES).default("pending"),
});

const newRunBody = z.object({
  task: z.string().trim().min(1).max(2000),
  readonly: z.boolean().default(false),
});
const decideBody = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().trim().max(1000).optional(),
  /** Who decided: kept in the browser for now, from sign-in once there is one. */
  by: z.string().trim().min(1).max(100),
});
const expiryBody = z.object({ seconds: z.number().int() });

/** Thrown for a bad request; turned into a 400 with the message. */
class BadRequest extends Error {}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new BadRequest(`${issue.path.join(".") || "input"}: ${issue.message}`);
  }
  return result.data;
}

/** The JSON body, or a 400 if it isn't JSON. */
async function body(req: { json(): Promise<unknown> }) {
  try {
    return await req.json();
  } catch {
    throw new BadRequest("body: expected JSON");
  }
}

export function createApp(ctx: ServerContext) {
  const { db, deps, schedule, events: hub } = ctx;
  const app = new Hono();

  app.get("/api/health", (c) => c.json({ ok: true }));

  app.get("/api/runs", async (c) => {
    const { status, limit } = parse(runsQuery, c.req.query());
    const runs = await listRuns(db, { status, limit });
    return c.json({ runs: runs.map(runSummary) });
  });

  app.get("/api/runs/:id", async (c) => {
    const id = c.req.param("id");
    // Expire first, so an approval past its deadline never shows as still waiting.
    await expireApprovals(db, { runId: id });
    const run = await getRun(db, id);
    if (!run) return c.json({ error: `No run ${id}` }, 404);
    const [approvals, events] = await Promise.all([listApprovals(db, { runId: id }), listEvents(db, id)]);
    return c.json(runDetail(run, approvals, events));
  });

  app.get("/api/approvals", async (c) => {
    const { status } = parse(approvalsQuery, c.req.query());
    await expireApprovals(db);
    return c.json({ approvals: await listApprovals(db, { status }) });
  });

  // Start a run. It's saved before this returns and advanced in the background: 202, follow it
  // with GET /api/runs/:id (or the event stream).
  app.post("/api/runs", async (c) => {
    const { task, readonly } = parse(newRunBody, await body(c.req));
    const run = await startRun(db, task, { ...deps, mode: readonly ? "readonly" : "full" });
    schedule(run.id);
    return c.json({ run: runSummary(run) }, 202);
  });

  // Decide an approval, the same way as `npm run approve`. If it was the turn's last open
  // decision, the run resumes and is scheduled.
  app.post("/api/approvals/:id/decide", async (c) => {
    const id = c.req.param("id");
    const { decision, reason, by } = parse(decideBody, await body(c.req));
    const found = await getApproval(db, id);
    if (!found) return c.json({ error: `No approval ${id}` }, 404);

    // Overdue: expired here first (and its run resumed), the same as the sweep would.
    const { resumedRunIds } = await expireApprovals(db, { runId: found.runId });
    for (const runId of resumedRunIds) schedule(runId);

    const result = await decide(db, id, decision, { by, reason: reason || undefined });
    if (!result.ok) {
      const now = result.approval;
      if (result.reason === "not_found") return c.json({ error: `No approval ${id}` }, 404);
      return result.reason === "expired"
        ? c.json({ error: `${id} expired before it was decided; the run continued without it`, approval: now }, 410)
        : c.json({ error: `${id} was already ${now?.status}${now?.decidedBy ? ` by ${now.decidedBy}` : ""}`, approval: now }, 409);
    }
    if (result.runResumed) schedule(found.runId);
    const waiting = result.runResumed ? [] : await listApprovals(db, { runId: found.runId, step: found.step, status: "pending" });
    return c.json({ approval: result.approval, runResumed: result.runResumed, waitingFor: waiting.map((a) => a.id) });
  });

  app.get("/api/settings/approval-expiry", async (c) => c.json({ seconds: await getApprovalExpiry(db) }));

  // Applies to new approvals only: waiting ones keep their deadline.
  app.put("/api/settings/approval-expiry", async (c) => {
    const { seconds } = parse(expiryBody, await body(c.req));
    try {
      await setApprovalExpiry(db, seconds);
    } catch (err) {
      if (err instanceof RangeError) throw new BadRequest(`seconds: ${err.message}`);
      throw err;
    }
    return c.json({ seconds });
  });

  // Live updates: every new run event, for every run (the browser filters).
  app.get("/api/events", (c) => streamEvents(c, db, hub));

  if (ctx.webDir) {
    const root = ctx.webDir;
    // Hashed files (assets/app-3f9a.js) never change; index.html must always be the newest.
    const cache = (path: string, c: { header(k: string, v: string): void }) =>
      c.header("Cache-Control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache");
    const outsideApi = (handler: MiddlewareHandler): MiddlewareHandler => (c, next) =>
      c.req.path === "/api" || c.req.path.startsWith("/api/") ? next() : handler(c, next);
    app.use("*", outsideApi(serveStatic({ root, onFound: cache })));
    // The app has one page: any other path gets it (unknown /api paths still get JSON 404s).
    app.get("*", outsideApi(serveStatic({ root, path: "index.html", onFound: cache })));
  }

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
    console.error("[server]", err);
    return c.json({ error: "Internal error" }, 500); // details stay in the server log
  });

  return app;
}

export type App = ReturnType<typeof createApp>;
