// One small database interface with two engines behind it:
// - Postgres (Neon in production) when DATABASE_URL is set
// - PGlite (Postgres compiled to WebAssembly, running inside Node) otherwise:
//   in memory for tests, saved to data/pglite for local dev.
// Both speak the same SQL, so the code above this file never knows which one it has.
import "../env.js";
import path from "node:path";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

export type Params = unknown[];

export interface Queryable {
  /** One statement, with $1, $2 ... placeholders. Returns the rows. */
  query<T = Record<string, unknown>>(sql: string, params?: Params): Promise<T[]>;
  /** One or more statements, no parameters. For migrations. */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  readonly engine: "postgres" | "pglite";
  /** Runs fn in a transaction: commits if it returns, rolls back if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type DbTarget =
  | { engine: "postgres"; url: string }
  | { engine: "pglite"; dir?: string }; // no dir = in memory

export const DEFAULT_PGLITE_DIR = path.resolve("data/pglite");

export function dbTargetFromEnv(env = process.env): DbTarget {
  if (env.DATABASE_URL) return { engine: "postgres", url: env.DATABASE_URL };
  return { engine: "pglite", dir: env.PGLITE_DIR ?? DEFAULT_PGLITE_DIR };
}

export async function openDb(target: DbTarget = dbTargetFromEnv()): Promise<Db> {
  return target.engine === "postgres" ? openPostgres(target.url) : openPglite(target.dir);
}

function openPostgres(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.DB_POOL_MAX ?? 5) });
  const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <T>(sql: string, params?: Params) => (await c.query(sql, params)).rows as T[],
    exec: async (sql: string) => void (await c.query(sql)),
  });
  return {
    engine: "postgres",
    ...wrap(pool),
    async transaction(fn) {
      // A transaction must stay on one connection, so take one from the pool for its whole life.
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn(wrap(client));
        await client.query("commit");
        return result;
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function openPglite(dir?: string): Promise<Db> {
  const lite = await PGlite.create(dir);
  type LiteTx = Pick<PGlite, "query" | "exec">;
  const wrap = (c: LiteTx): Queryable => ({
    query: async <T>(sql: string, params?: Params) => (await c.query<T>(sql, params)).rows,
    exec: async (sql: string) => void (await c.exec(sql)),
  });
  return {
    engine: "pglite",
    ...wrap(lite),
    transaction: (fn) => lite.transaction((tx) => fn(wrap(tx))),
    close: () => lite.close(),
  };
}
