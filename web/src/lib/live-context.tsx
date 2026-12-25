// Puts the live connection on the page: reloads stale data as events arrive, and tells the
// top bar whether it's connected. Later steps (chat, canvas) subscribe to the events too.
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { connectLive, staleKeys, type LiveEvent, type LiveStatus } from "./live";

interface Live {
  status: LiveStatus;
  /** Get every new event. Returns the function that stops it. */
  subscribe(fn: (event: LiveEvent) => void): () => void;
}

const LiveContext = createContext<Live | null>(null);

export function useLive(): Live {
  const ctx = useContext(LiveContext);
  if (!ctx) throw new Error("useLive needs a LiveProvider");
  return ctx;
}

export function LiveProvider({ children, open }: { children: ReactNode; open?: (url: string) => EventSource }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const listeners = useRef(new Set<(event: LiveEvent) => void>());

  useEffect(
    () =>
      connectLive({
        open,
        onStatus: setStatus,
        onReset: () => void queryClient.invalidateQueries(),
        onEvent: (event) => {
          for (const key of staleKeys(event)) void queryClient.invalidateQueries({ queryKey: key });
          for (const fn of listeners.current) fn(event);
        },
      }),
    [queryClient, open],
  );

  // Stable, so components can subscribe in an effect without re-subscribing on every render.
  const subscribe = useCallback((fn: (event: LiveEvent) => void) => {
    listeners.current.add(fn);
    return () => void listeners.current.delete(fn);
  }, []);
  const value = useMemo(() => ({ status, subscribe }), [status, subscribe]);

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
