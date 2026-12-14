// One small database interface with two engines behind it:
// - Postgres (Neon in production) when DATABASE_URL is set
// - PGlite (Postgres compiled to WebAssembly, running inside Node) otherwise:
//   in memory for tests, saved to data/pglite for local dev.
// Both speak the same SQL, so the code above this file never knows which one it has.
import "../env.js";
import fs from "node:fs";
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
  const unlock = dir ? lockDir(dir) : () => {};
  let lite: PGlite;
  try {
    lite = await PGlite.create(dir);
  } catch (err) {
    unlock();
    throw err;
  }
  type LiteTx = Pick<PGlite, "query" | "exec">;
  const wrap = (c: LiteTx): Queryable => ({
    query: async <T>(sql: string, params?: Params) => (await c.query<T>(sql, params)).rows,
    exec: async (sql: string) => void (await c.exec(sql)),
  });
  return {
    engine: "pglite",
    ...wrap(lite),
    transaction: (fn) => lite.transaction((tx) => fn(wrap(tx))),
    close: () => lite.close().finally(unlock),
  };
}

export class DbBusyError extends Error {
  constructor(dir: string, pid: number) {
    super(
      `The local database (${dir}) is open in another process (pid ${pid}). PGlite allows one process at a time: ` +
        `stop that one, or set DATABASE_URL to use Postgres (Neon) so several processes can share it.`,
    );
    this.name = "DbBusyError";
  }
}

/**
 * PGlite keeps its files in one folder and has no lock of its own: two processes writing to
 * it would corrupt it. Take a lock file holding our pid; a lock left by a process that died
 * is taken over. Returns the function that releases it.
 */
function lockDir(dir: string): () => void {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const file = `${dir}.lock`;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" }); // fails if it exists
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number(fs.readFileSync(file, "utf8"));
      if (pid && pid !== process.pid && isAlive(pid)) throw new DbBusyError(dir, pid);
      fs.rmSync(file, { force: true }); // stale: its process is gone
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release); // closed normally: the exit hook isn't needed (and would pile up over reopens)
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === String(process.pid)) fs.rmSync(file, { force: true });
  };
  process.on("exit", release); // a crash or process.exit still frees it (a hard kill leaves a stale lock, taken over next time)
  return release;
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0); // signal 0: only checks that the process exists
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // exists, but not ours
  }
}
