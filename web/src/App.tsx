import { ApprovalsPanel } from "./components/approvals/ApprovalsPanel";
import { ChatPanel } from "./components/chat/ChatPanel";
import { RunDrawer } from "./components/run/RunDrawer";
import { SystemCanvas } from "./components/system/SystemCanvas";
import { TopBar } from "./components/TopBar";

export function App() {
  return (
    <div className="flex h-full flex-col">
      <TopBar />
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(320px,400px)_1fr_minmax(320px,400px)]">
        <ApprovalsPanel />
        <SystemCanvas />
        <ChatPanel />
      </div>
      <RunDrawer />
    </div>
  );
}
