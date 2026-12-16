// The HTTP API: a thin layer over the same functions the CLI uses, so the rules live in one
// place. createApp() builds the app without opening a port: tests call app.request() directly.
// Design: docs/design/web-ui.md
import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { expireApprovals, listApprovals } from "../runs/approvals.js";
import { getRun, listEvents, listRuns } from "../runs/store.js";
import { RUN_STATUSES } from "../runs/types.js";
import { runDetail, runSummary } from "./views.js";

export interface ServerContext {
  db: Db;
}

const APPROVAL_STATUSES = ["pending", "approved", "rejected", "expired"] as const;

const runsQuery = z.object({
  status: z.enum(RUN_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const approvalsQuery = z.object({
  status: z.enum(APPROVAL_STATUSES).default("pending"),
});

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

export function createApp(ctx: ServerContext) {
  const { db } = ctx;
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

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
    console.error("[server]", err);
    return c.json({ error: "Internal error" }, 500); // details stay in the server log
  });

  return app;
}

export type App = ReturnType<typeof createApp>;
