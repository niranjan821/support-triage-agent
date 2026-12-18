import { ApprovalsPanel } from "./components/approvals/ApprovalsPanel";
import { ChatPanel } from "./components/chat/ChatPanel";
import { RunDrawer } from "./components/run/RunDrawer";
import { TopBar } from "./components/TopBar";

/** Until step 6: says what goes here, in the page's own style. */
function Upcoming({ title, text, className }: { title: string; text: string; className?: string }) {
  return (
    <section aria-label={title} className={className}>
      <h2 className="px-5 pt-4 pb-3 text-[13px] font-semibold tracking-[0.06em] text-ink-2 uppercase">{title}</h2>
      <p className="px-5 text-[13px] text-muted">{text}</p>
    </section>
  );
}

export function App() {
  return (
    <div className="flex h-full flex-col">
      <TopBar />
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(320px,400px)_1fr_minmax(320px,400px)]">
        <ApprovalsPanel />
        <Upcoming
          title="System"
          text="The live architecture view arrives in step 6."
          className="bg-[radial-gradient(#1c1f23_1px,transparent_1px)] [background-size:20px_20px]"
        />
        <ChatPanel />
      </div>
      <RunDrawer />
    </div>
  );
}
