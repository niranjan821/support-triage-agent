// Applies db/migrations/*.sql in name order, skipping files already applied.
// Applied files are recorded in schema_migrations.
//
// Everything runs in one transaction behind an advisory lock:
// - if any file fails, nothing from this run is kept (no half-migrated database)
// - if two instances start at once, the second waits, then finds nothing left to do
//
// npm run db:migrate. On Neon, set DATABASE_URL_UNPOOLED to the direct connection
// string: migrations should not go through the pooler.
import "../env.js";
import fs from "node:fs";
import path from "node:path";
import { openDb, type Db } from "./client.js";

export const MIGRATIONS_DIR = path.resolve("db/migrations");
const MIGRATION_LOCK_ID = 727_001; // any fixed number; only this script uses it

export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  return db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock($1)", [MIGRATION_LOCK_ID]);
    await tx.exec(`create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )`);
    const done = new Set((await tx.query<{ name: string }>("select name from schema_migrations")).map((r) => r.name));
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      try {
        await tx.exec(fs.readFileSync(path.join(dir, file), "utf8"));
      } catch (err) {
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
      await tx.query("insert into schema_migrations (name) values ($1)", [file]);
      applied.push(file);
    }
    return applied;
  });
}

// Run directly: npm run db:migrate
if (process.argv[1]?.replace(/\\/g, "/").endsWith("src/db/migrate.ts")) {
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  const db = await openDb(url ? { engine: "postgres", url } : undefined);
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `Applied ${applied.join(", ")} (${db.engine})` : `Database is up to date (${db.engine})`);
  } finally {
    await db.close();
  }
}
