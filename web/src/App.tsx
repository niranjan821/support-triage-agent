import { lazy, Suspense } from "react";
import { ApprovalsPanel } from "./components/approvals/ApprovalsPanel";
import { ChatPanel } from "./components/chat/ChatPanel";
import { RunDrawer } from "./components/run/RunDrawer";
import { TopBar } from "./components/TopBar";

// The canvas library is about 90 kB gzipped: load it separately, so approvals and chat (what a
// person acts on) appear first and the diagram follows a moment later.
const SystemCanvas = lazy(() => import("./components/system/SystemCanvas").then((m) => ({ default: m.SystemCanvas })));

/** Holds the canvas's place, in its style, while it loads. */
function CanvasLoading() {
  return (
    <section aria-label="System" aria-busy className="bg-[radial-gradient(#1c1f23_1.5px,transparent_1.5px)] [background-size:20px_20px]">
      <h2 className="px-5 pt-4 pb-3 text-[13px] font-semibold tracking-[0.06em] text-ink-2 uppercase">System</h2>
      <p className="px-5 text-[13px] text-muted">Loading the diagram…</p>
    </section>
  );
}

export function App() {
  return (
    <div className="flex h-full flex-col">
      <TopBar />
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(320px,400px)_1fr_minmax(320px,400px)]">
        <ApprovalsPanel />
        <Suspense fallback={<CanvasLoading />}>
          <SystemCanvas />
        </Suspense>
        <ChatPanel />
      </div>
      <RunDrawer />
    </div>
  );
}
