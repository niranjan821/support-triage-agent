// The chat: a feed of runs, not a conversation (design decision 6). Each message starts its own
// run; the feed shows the latest runs from anywhere (this page, the CLI, the evals), newest last.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, keys } from "../../lib/api";
import { RunCard } from "./RunCard";

export const FEED_LIMIT = 10;

export function ChatPanel() {
  const queryClient = useQueryClient();
  const { data: runs, isPending, isError, refetch } = useQuery({ queryKey: keys.runs, queryFn: () => api.runs(FEED_LIMIT) });
  const [task, setTask] = useState("");
  const [readonly, setReadonly] = useState(false);
  const feed = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Following the newest run: true until the person scrolls up to read something older. */
  const pinned = useRef(true);

  const start = useMutation({
    mutationFn: api.startRun,
    onSuccess: () => {
      setTask("");
      void queryClient.invalidateQueries({ queryKey: keys.runs });
    },
  });

  // Oldest first, so the newest sits above the input, as in any chat.
  const ordered = [...(runs ?? [])].reverse();
  const newest = ordered.at(-1)?.id;

  // A new run (from here or anywhere): go to it.
  useEffect(() => {
    pinned.current = true;
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [newest]);

  // Cards grow as runs work (thinking, tool calls, the answer): stay at the bottom while pinned.
  useEffect(() => {
    const el = feed.current;
    if (!el || !list.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(list.current);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const el = feed.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = task.trim();
    if (text && !start.isPending) start.mutate({ task: text, readonly });
  };

  return (
    <aside aria-label="Chat" className="flex min-h-0 flex-col border-line max-lg:border-t lg:border-l">
      <h2 className="px-5 pt-4 pb-3 text-[13px] font-semibold tracking-[0.06em] text-ink-2 uppercase">Chat</h2>

      <div ref={feed} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div ref={list} className="flex flex-col gap-4 px-4 pb-4">
          {isPending && <p className="px-1 text-[13px] text-muted">Loading…</p>}
          {isError && (
            <p role="alert" className="px-1 text-[13px] text-bad-text">
              Couldn't load runs.{" "}
              <button type="button" onClick={() => void refetch()} className="underline">
                Retry
              </button>
            </p>
          )}
          {runs && runs.length === 0 && (
            <p className="px-1 text-[13px] leading-5 text-muted">
              No runs yet. Ask the agent to triage a case, for example “Triage CASE-1004”, and watch it work.
            </p>
          )}
          {ordered.map((run) => (
            <RunCard key={run.id} summary={run} />
          ))}
        </div>
      </div>

      <form onSubmit={submit} className="flex flex-col gap-2 border-t border-line px-4 pt-3 pb-4">
        {start.isError && (
          <p role="alert" className="text-[13px] text-bad-text">
            Couldn't start the run: {start.error.message}
          </p>
        )}
        <div className="flex gap-2">
          <label htmlFor="task" className="sr-only">
            Message
          </label>
          <input
            id="task"
            value={task}
            onChange={(e) => setTask(e.target.value)}
            placeholder="Triage CASE-1004, or ask a question"
            maxLength={2000}
            autoComplete="off"
            className="h-10 min-w-0 flex-1 rounded-lg border border-edge bg-panel px-3 placeholder:text-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
          />
          <button
            type="submit"
            disabled={!task.trim() || start.isPending}
            className="h-10 rounded-lg bg-ink px-4 text-[13px] font-semibold text-ground hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {start.isPending ? "Starting…" : "Send"}
          </button>
        </div>
        <label className="flex items-center gap-2 text-[12px] text-muted">
          <input type="checkbox" checked={readonly} onChange={(e) => setReadonly(e.target.checked)} className="accent-human" />
          Read-only: the agent gets no write tools, so it can only look things up and recommend
        </label>
      </form>
    </aside>
  );
}
