// Small helpers for printing runs and approvals in a terminal.
import type { Approval } from "../runs/approvals.js";
import type { RunStatus } from "../runs/types.js";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  dim: paint("2"),
  bold: paint("1"),
  yellow: paint("33"),
  green: paint("32"),
  red: paint("31"),
  cyan: paint("36"),
};

/**
 * "90s", "2m", "1h", "7d" or a plain number of seconds → seconds.
 * Returns null for anything else (the caller prints the usage).
 */
export function parseDuration(text: string): number | null {
  const m = /^(\d+)\s*(s|m|h|d)?$/i.exec(text.trim());
  if (!m) return null;
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase() as "s" | "m" | "h" | "d"];
  return Number(m[1]) * unit;
}

/** Seconds → "45s", "2m", "1h 30m", "7d". Two units at most: it's for people, not for maths. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds)); // down, so "expires in" never claims more time than is left
  const units: [string, number][] = [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];
  const parts: string[] = [];
  let rest = s;
  for (const [name, size] of units) {
    if (rest >= size || (name === "s" && parts.length === 0)) {
      parts.push(`${Math.floor(rest / size)}${name}`);
      rest %= size;
    }
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

export const ago = (d: Date, now = new Date()) => `${formatDuration((now.getTime() - d.getTime()) / 1000)} ago`;

/** "expires in 23h 59m", or "overdue" if it's past (the sweep will expire it). */
export function expiresIn(a: Pick<Approval, "expiresAt">, now = new Date()) {
  const left = (a.expiresAt.getTime() - now.getTime()) / 1000;
  return left > 0 ? `expires in ${formatDuration(left)}` : "overdue";
}

export function statusLabel(status: RunStatus | Approval["status"]): string {
  switch (status) {
    case "done":
    case "approved":
      return c.green(status);
    case "awaiting_approval":
    case "pending":
      return c.yellow(status);
    case "running":
    case "queued":
      return c.cyan(status);
    default:
      return c.red(status); // failed, step_limit, token_limit, rejected, expired
  }
}

/** One line, at most n characters. */
export function clip(text: string, n: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

/** An approval's frozen arguments, one per line, the way the approver will see them. */
export function argLines(args: Record<string, unknown>, indent = "  "): string[] {
  return Object.entries(args).map(([k, v]) => {
    const text = typeof v === "string" ? v : JSON.stringify(v);
    return `${indent}${c.dim(k + ":")} ${text.replace(/\\n/g, "\n").replace(/\n/g, `\n${indent}  `)}`;
  });
}

/** Pad to a width, ignoring colour codes. */
export function pad(text: string, width: number) {
  const visible = text.replace(/\x1b\[\d+m/g, "").length;
  return text + " ".repeat(Math.max(0, width - visible));
}
