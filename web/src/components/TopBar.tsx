import { useDecider } from "../lib/decider";
import { useLive } from "../lib/live-context";
import type { LiveStatus } from "../lib/live";
import { cn } from "../lib/utils";

const STATUS: Record<LiveStatus, { label: string; className: string }> = {
  connecting: { label: "Connecting", className: "text-muted border-edge" },
  live: { label: "Live", className: "text-ok border-[#1F3A2A]" },
  reconnecting: { label: "Reconnecting", className: "text-human border-human-line" },
};

export function TopBar() {
  const { status } = useLive();
  const { name, changeName } = useDecider();
  const s = STATUS[status];
  return (
    <header className="flex h-14 flex-none items-center gap-4 border-b border-line px-5">
      <h1 className="text-[15px] font-semibold tracking-[-0.01em]">
        Triage agent <span className="font-normal text-muted">live tracker</span>
      </h1>
      <span role="status" className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 text-[12px]", s.className)}>
        <span aria-hidden className="size-1.5 rounded-full bg-current" />
        {s.label}
      </span>
      <span className="flex-1" />
      <button
        type="button"
        onClick={changeName}
        className="inline-flex h-8 items-center gap-2 rounded-lg border border-edge bg-panel px-3 text-[13px] hover:bg-raised"
      >
        {name ? (
          <>
            <span className="text-muted">Deciding as</span> {name}
          </>
        ) : (
          <span className="text-muted">Set your name</span>
        )}
      </button>
    </header>
  );
}
