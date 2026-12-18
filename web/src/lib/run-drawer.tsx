// Which run the drawer shows, kept in the URL (?run=run_x) so a link opens it directly.
// replaceState, not pushState: opening and closing runs doesn't fill the browser's history.
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

const PARAM = "run";

interface RunDrawer {
  runId: string | null;
  open(runId: string): void;
  close(): void;
}

const RunDrawerContext = createContext<RunDrawer | null>(null);

export function useRunDrawer(): RunDrawer {
  const ctx = useContext(RunDrawerContext);
  if (!ctx) throw new Error("useRunDrawer needs a RunDrawerProvider");
  return ctx;
}

function setParam(runId: string | null) {
  const url = new URL(window.location.href);
  if (runId) url.searchParams.set(PARAM, runId);
  else url.searchParams.delete(PARAM);
  window.history.replaceState(window.history.state, "", url);
}

export function RunDrawerProvider({ children }: { children: ReactNode }) {
  const [runId, setRunId] = useState<string | null>(() => new URL(window.location.href).searchParams.get(PARAM));
  const open = useCallback((id: string) => {
    setParam(id);
    setRunId(id);
  }, []);
  const close = useCallback(() => {
    setParam(null);
    setRunId(null);
  }, []);
  return <RunDrawerContext.Provider value={{ runId, open, close }}>{children}</RunDrawerContext.Provider>;
}
