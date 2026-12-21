// Which canvas lines are lit right now: each event of the followed run lights the lines it
// used for `ms`. Overlapping events keep a line lit until the last one ends (a count per line).
import { useEffect, useState } from "react";
import { useLive } from "./live-context";
import { linesFor, type LineId } from "./system";

export const FLASH_MS = 1000;

export function useFlashes(runId: string | null, ms = FLASH_MS): Set<LineId> {
  const { subscribe } = useLive();
  const [lit, setLit] = useState<Map<LineId, number>>(new Map());

  useEffect(() => {
    setLit(new Map()); // a different run: start dark
    if (!runId) return;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const bump = (lines: LineId[], by: 1 | -1) =>
      setLit((now) => {
        const next = new Map(now);
        for (const id of lines) {
          const n = (next.get(id) ?? 0) + by;
          if (n > 0) next.set(id, n);
          else next.delete(id);
        }
        return next;
      });
    const stop = subscribe((event) => {
      if (event.runId !== runId) return;
      const lines = linesFor(event);
      bump(lines, 1);
      const timer = setTimeout(() => {
        timers.delete(timer);
        bump(lines, -1);
      }, ms);
      timers.add(timer);
    });
    return () => {
      stop();
      timers.forEach(clearTimeout);
    };
  }, [runId, ms, subscribe]);

  return new Set(lit.keys());
}
