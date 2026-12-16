// npm run serve: the API server (and, from step 4, the web app).
// PORT defaults to 8787. Starting runs and the worker loop arrive in step 2.
import "../env.js";
import { serve } from "@hono/node-server";
import { DbBusyError, openDb } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 8787);

const db = await openDb().catch((err) => {
  if (!(err instanceof DbBusyError)) throw err;
  console.error(err.message);
  process.exit(1);
});
await migrate(db);

const server = serve({ fetch: createApp({ db }).fetch, port }, (info) => {
  console.log(`API listening on http://localhost:${info.port}`);
});

let stopping = false;
const stop = () => {
  if (stopping) process.exit(130); // a second Ctrl+C: don't wait
  stopping = true;
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop); // Cloud Run sends SIGTERM before stopping an instance
