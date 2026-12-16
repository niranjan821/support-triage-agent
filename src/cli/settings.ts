// npm run settings                              show every setting
// npm run settings -- approval-expiry           show the approval expiry
// npm run settings -- approval-expiry 2m        change it (90s, 2m, 1h, 7d; 1 minute to 7 days)
import { getApprovalExpiry, setApprovalExpiry } from "../runs/settings.js";
import type { CliContext, ExitCode } from "./context.js";
import { c, formatDuration, parseDuration } from "./format.js";

const USAGE = "Usage: npm run settings -- approval-expiry [duration]   e.g. 90s, 2m, 1h, 7d (1 minute to 7 days)";

export async function settingsCommand(ctx: CliContext, args: string[]): Promise<ExitCode> {
  const { db, out } = ctx;
  const [name, value] = args;
  if (name !== undefined && name !== "approval-expiry") {
    out(c.red(`Unknown setting: ${name}`));
    out(USAGE);
    return 1;
  }
  if (value === undefined) {
    out(`approval-expiry  ${formatDuration(await getApprovalExpiry(db))}`);
    return 0;
  }
  const seconds = parseDuration(value);
  if (seconds === null) {
    out(c.red(`Not a duration: ${value}`));
    out(USAGE);
    return 1;
  }
  try {
    await setApprovalExpiry(db, seconds);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    out(c.red(err.message));
    return 1;
  }
  out(`approval-expiry  ${formatDuration(seconds)}  ${c.dim("(applies to new approvals; waiting ones keep their deadline)")}`);
  return 0;
}
