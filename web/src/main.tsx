import "@fontsource/geist/400.css";
import "@fontsource/geist/500.css";
import "@fontsource/geist/600.css";
import "@fontsource/geist-mono/400.css";
import "@fontsource/geist-mono/500.css";
import "./index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { DeciderProvider } from "./lib/decider";
import { LiveProvider } from "./lib/live-context";
import { RunDrawerProvider } from "./lib/run-drawer";

// Live events keep the data fresh, so no refetching on every window focus.
const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <LiveProvider>
        <DeciderProvider>
          <RunDrawerProvider>
            <App />
          </RunDrawerProvider>
        </DeciderProvider>
      </LiveProvider>
    </QueryClientProvider>
  </StrictMode>,
);
