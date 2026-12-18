// Test helpers for the web app: a fake API (fetch), a fake event stream, and a render that
// wraps a component in the page's providers.
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, vi } from "vitest";
import type { Approval } from "../lib/api";
import { DeciderProvider } from "../lib/decider";
import { LiveProvider } from "../lib/live-context";
import { RunDrawerProvider } from "../lib/run-drawer";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

type Reply = { status?: number; body: unknown };
type Route = (body: unknown) => Reply | Promise<Reply>;

/** Replaces fetch. Routes are "METHOD /path"; every call is recorded. Unknown routes are a 404. */
export function fakeApi(routes: Record<string, Route>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const route = routes[`${method} ${path}`];
    const reply = route ? await route(body) : { status: 404, body: { error: "Not found" } };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return { calls, routes, posts: () => calls.filter((c) => c.method !== "GET") };
}

/** Stands in for the browser's EventSource. */
export class FakeEventSource {
  static last: FakeEventSource | null = null;
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((e: MessageEvent<string>) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (e: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  fail(giveUp = false) {
    this.readyState = giveUp ? 2 : 0;
    this.onerror?.();
  }
  emit(type: string, id: number, data: Record<string, unknown> = {}) {
    const e = new MessageEvent<string>(type, { data: JSON.stringify(data), lastEventId: String(id) });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

export const openFake = (url: string) => new FakeEventSource(url) as unknown as EventSource;

/** Render inside the page's providers, with a fresh cache and the fake event stream. */
export function renderWithProviders(ui: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <LiveProvider open={openFake}>
        <DeciderProvider>
          <RunDrawerProvider>{ui}</RunDrawerProvider>
        </DeciderProvider>
      </LiveProvider>
    </QueryClientProvider>,
  );
  return { ...result, queryClient };
}

let n = 0;
/** A pending approval, expiring in a day unless told otherwise. */
export function approval(over: Partial<Approval> = {}): Approval {
  n++;
  return {
    id: `apr_${n}`,
    runId: "run_A",
    step: 2,
    callIndex: n,
    tool: "send_reply",
    args: { case_id: "CASE-1002", message: "Hi Maya, upload the new SAML certificate." },
    warnings: [],
    status: "pending",
    reason: null,
    decidedBy: null,
    decidedAt: null,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    createdAt: new Date().toISOString(),
    ...over,
  };
}
