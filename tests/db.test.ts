import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dbTargetFromEnv, openDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";

let db: Db;
beforeEach(async () => {
  db = await openDb({ engine: "pglite" }); // fresh in-memory Postgres per test
});
afterEach(async () => {
  await db.close();
});

describe("migrations", () => {
  it("create the run tables on an empty database", async () => {
    expect(await migrate(db)).toEqual(["001_runs.sql", "002_run_system_prompt.sql", "003_run_attempts.sql"]);
    const tables = await db.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    expect(tables.map((t) => t.table_name)).toEqual(["approvals", "run_events", "runs", "schema_migrations", "settings"]);
  });

  it("do nothing the second time", async () => {
    await migrate(db);
    expect(await migrate(db)).toEqual([]);
  });

  it("seed the default approval expiry of 24h", async () => {
    await migrate(db);
    const [row] = await db.query<{ value: number }>("select value from settings where key = 'approval_expiry_seconds'");
    expect(row.value).toBe(86400);
  });

  it("keep nothing from a run where one file fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-"));
    fs.writeFileSync(path.join(dir, "001_ok.sql"), "create table a (id int);");
    fs.writeFileSync(path.join(dir, "002_broken.sql"), "create table b (id nonsense_type);");
    try {
      await expect(migrate(db, dir)).rejects.toThrow(/002_broken\.sql/);
      const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from information_schema.tables where table_name in ('a', 'schema_migrations')");
      expect(n).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("schema rules", () => {
  beforeEach(async () => {
    await migrate(db);
    await db.query(
      `insert into runs (id, task, mode, status, contents, system_prompt, prompt_version, tools_offered)
       values ('r1', 'Triage CASE-1004', 'full', 'running', '[]', 'You are a test agent.', 'v1', array['get_case'])`,
    );
  });

  it("reject an unknown run status", async () => {
    await expect(db.query("update runs set status = 'sleeping' where id = 'r1'")).rejects.toThrow(/check constraint/);
  });

  it("allow only one approval per call in a turn", async () => {
    const insert = `insert into approvals (id, run_id, step, call_index, tool, args, expires_at)
                    values ($1, 'r1', 3, 0, 'send_reply', '{}', now() + interval '1 day')`;
    await db.query(insert, ["a1"]);
    await expect(db.query(insert, ["a2"])).rejects.toThrow(/duplicate key/);
  });
});

describe("transactions", () => {
  it("roll back everything when the function throws", async () => {
    await db.exec("create table t (id int)");
    await expect(
      db.transaction(async (tx) => {
        await tx.query("insert into t values (1)");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await db.query("select * from t")).toEqual([]);
  });

  it("commit and return the value when it succeeds", async () => {
    await db.exec("create table t (id int)");
    const out = await db.transaction(async (tx) => {
      await tx.query("insert into t values ($1)", [7]);
      return "ok";
    });
    expect(out).toBe("ok");
    expect(await db.query("select id from t")).toEqual([{ id: 7 }]);
  });
});

describe("choosing the engine", () => {
  it("uses Postgres when DATABASE_URL is set, PGlite otherwise", () => {
    expect(dbTargetFromEnv({ DATABASE_URL: "postgres://x" })).toEqual({ engine: "postgres", url: "postgres://x" });
    expect(dbTargetFromEnv({ PGLITE_DIR: "/tmp/x" })).toEqual({ engine: "pglite", dir: "/tmp/x" });
  });
});
