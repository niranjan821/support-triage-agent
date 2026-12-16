// The CRM data layer. In a real deployment these functions would call the
// Salesforce REST API (or Dynamics / HubSpot). The agent never sees this file:
// it only sees the MCP tools in src/mcp/server.ts, so swapping the backend
// does not change the agent.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import path from "node:path";

export const DEFAULT_DB_PATH = path.resolve("data/crm.db");

export function openDb(dbPath = process.env.DB_PATH ?? DEFAULT_DB_PATH) {
  return new DatabaseSync(dbPath);
}

export type Db = DatabaseSync;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, plan TEXT NOT NULL,
  region TEXT NOT NULL, arr_usd INTEGER NOT NULL, health TEXT NOT NULL,
  csm TEXT
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  subject TEXT NOT NULL, description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new', priority TEXT, category TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS case_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL REFERENCES cases(id),
  kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
);
-- One row per write done with an idempotency key: a repeat of the key returns this result.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY, tool TEXT NOT NULL, args_hash TEXT NOT NULL,
  result TEXT NOT NULL, created_at TEXT NOT NULL
);
`;

export const STATUSES = ["new", "in_progress", "waiting_on_customer", "escalated", "closed"] as const;
export const PRIORITIES = ["P1", "P2", "P3"] as const;
export const CATEGORIES = ["billing", "access", "integration", "api", "privacy", "outage", "how_to", "security", "feature_request"] as const;
export const TEAMS = ["billing", "privacy", "engineering", "security", "product"] as const;

const now = () => new Date().toISOString();

export function getCase(db: Db, caseId: string) {
  const c = db
    .prepare(
      `SELECT c.*, ct.name AS contact_name, ct.email AS contact_email, ct.role AS contact_role
       FROM cases c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = ?`,
    )
    .get(caseId);
  if (!c) return null;
  const notes = db.prepare(`SELECT kind, body, created_at FROM case_notes WHERE case_id = ? ORDER BY id`).all(caseId);
  return { ...c, notes };
}

export function listOpenCases(db: Db, limit = 20) {
  return db
    .prepare(
      `SELECT c.id, c.subject, c.status, c.priority, a.name AS account, a.plan
       FROM cases c JOIN accounts a ON a.id = c.account_id
       WHERE c.status != 'closed' ORDER BY c.created_at LIMIT ?`,
    )
    .all(limit);
}

export function getAccount(db: Db, accountId: string) {
  const a = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
  if (!a) return null;
  const contacts = db.prepare(`SELECT id, name, email, role FROM contacts WHERE account_id = ?`).all(accountId);
  const recentCases = db
    .prepare(`SELECT id, subject, status, priority, created_at FROM cases WHERE account_id = ? ORDER BY created_at DESC LIMIT 5`)
    .all(accountId);
  return { ...a, contacts, recent_cases: recentCases };
}

export function searchAccounts(db: Db, query: string) {
  return db
    .prepare(`SELECT id, name, plan, region FROM accounts WHERE name LIKE ? ORDER BY name LIMIT 10`)
    .all(`%${query}%`);
}

export function updateCase(
  db: Db,
  caseId: string,
  fields: { status?: string; priority?: string; category?: string; internal_note?: string },
) {
  if (!db.prepare(`SELECT 1 FROM cases WHERE id = ?`).get(caseId)) throw new Error(`Case ${caseId} not found`);
  for (const col of ["status", "priority", "category"] as const) {
    const v = fields[col];
    if (v !== undefined) db.prepare(`UPDATE cases SET ${col} = ? WHERE id = ?`).run(v, caseId);
  }
  if (fields.internal_note) addNote(db, caseId, "internal_note", fields.internal_note);
  return getCase(db, caseId);
}

export function addNote(db: Db, caseId: string, kind: string, body: string) {
  db.prepare(`INSERT INTO case_notes (case_id, kind, body, created_at) VALUES (?, ?, ?, ?)`).run(caseId, kind, body, now());
}

export function sendReply(db: Db, caseId: string, message: string) {
  if (!db.prepare(`SELECT 1 FROM cases WHERE id = ?`).get(caseId)) throw new Error(`Case ${caseId} not found`);
  // Simulated: a real system would send the email through the CRM.
  // Models sometimes emit a literal backslash-n instead of a line break; normalise it.
  addNote(db, caseId, "reply_to_customer", message.replace(/\\n/g, "\n"));
  db.prepare(`UPDATE cases SET status = 'waiting_on_customer' WHERE id = ? AND status IN ('new','in_progress')`).run(caseId);
  return { sent: true, case_id: caseId };
}

export function escalateCase(db: Db, caseId: string, team: string, reason: string) {
  if (!db.prepare(`SELECT 1 FROM cases WHERE id = ?`).get(caseId)) throw new Error(`Case ${caseId} not found`);
  addNote(db, caseId, `escalated_to_${team}`, reason);
  db.prepare(`UPDATE cases SET status = 'escalated' WHERE id = ?`).run(caseId);
  return { escalated: true, case_id: caseId, team };
}

/** Keys are kept this long: longer than any approval can wait (7 days max) plus its retries. */
export const IDEMPOTENCY_KEY_DAYS = 8;

/** Delete idempotency keys older than `days`. The CRM cleans up its own table. Returns how many. */
export function pruneIdempotencyKeys(db: Db, days = IDEMPOTENCY_KEY_DAYS, nowMs = Date.now()) {
  const cutoff = new Date(nowMs - days * 86400_000).toISOString();
  return Number(db.prepare(`DELETE FROM idempotency_keys WHERE created_at < ?`).run(cutoff).changes);
}

export class IdempotencyConflictError extends Error {
  constructor(readonly key: string) {
    super(`Idempotency key ${key} was already used for a different call. Not done.`);
    this.name = "IdempotencyConflictError";
  }
}

/** JSON with object keys sorted at every level, so the same args always hash the same
 *  (Postgres jsonb, which stores the paused turn, doesn't keep key order). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Do a write at most once per key.
 * The key check, the write and saving the key happen in ONE transaction, so a crash
 * leaves either all of them or none. That's what makes a retry safe: no saved key
 * means the write really didn't happen.
 *   - new key: do the write, save the key and its result
 *   - same key, same tool and args: don't write again, return the saved result (replayed)
 *   - same key, different call: refuse (a bug, not a retry)
 * If the write throws, nothing is saved, so a retry tries it again.
 */
export function idempotent<T>(db: Db, key: string, tool: string, args: unknown, write: () => T): { result: T; replayed: boolean } {
  const argsHash = createHash("sha256").update(canonicalJson(args)).digest("hex");
  db.exec("BEGIN IMMEDIATE"); // take the write lock now, so two servers can't both see "new key"
  try {
    const saved = db.prepare(`SELECT tool, args_hash, result FROM idempotency_keys WHERE key = ?`).get(key) as
      | { tool: string; args_hash: string; result: string }
      | undefined;
    if (saved) {
      if (saved.tool !== tool || saved.args_hash !== argsHash) throw new IdempotencyConflictError(key);
      db.exec("COMMIT");
      return { result: JSON.parse(saved.result) as T, replayed: true };
    }
    const result = write();
    db.prepare(`INSERT INTO idempotency_keys (key, tool, args_hash, result, created_at) VALUES (?, ?, ?, ?, ?)`).run(
      key,
      tool,
      argsHash,
      JSON.stringify(result),
      now(),
    );
    db.exec("COMMIT");
    return { result, replayed: false };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
