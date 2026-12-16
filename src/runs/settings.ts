// Settings an operator can change at runtime (stored in the settings table).
// Approval expiry: new approvals get now() + this many seconds; existing approvals keep theirs.
import type { Queryable } from "../db/client.js";
import { DEFAULT_APPROVAL_EXPIRY_SECONDS } from "./approvals.js";

export const MIN_APPROVAL_EXPIRY_SECONDS = 60; // 1 minute: short enough to demo an expiry
export const MAX_APPROVAL_EXPIRY_SECONDS = 7 * 86400; // 7 days: idempotency keys are kept at least this long

export async function getApprovalExpiry(db: Queryable): Promise<number> {
  const [row] = await db.query<{ seconds: number }>(
    "select (value #>> '{}')::int as seconds from settings where key = 'approval_expiry_seconds'",
  );
  return row?.seconds ?? DEFAULT_APPROVAL_EXPIRY_SECONDS;
}

export async function setApprovalExpiry(db: Queryable, seconds: number): Promise<void> {
  if (!Number.isInteger(seconds) || seconds < MIN_APPROVAL_EXPIRY_SECONDS || seconds > MAX_APPROVAL_EXPIRY_SECONDS) {
    throw new RangeError(`Approval expiry must be a whole number of seconds from ${MIN_APPROVAL_EXPIRY_SECONDS} (1 minute) to ${MAX_APPROVAL_EXPIRY_SECONDS} (7 days)`);
  }
  await db.query(
    `insert into settings (key, value, updated_at) values ('approval_expiry_seconds', $1::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify(seconds)],
  );
}
