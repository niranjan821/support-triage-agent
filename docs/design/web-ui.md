# Design: web interface

**Status:** approved, being built (steps 1–6 done) · **Date:** 2026-12-16

## Problem

Everything the agent does is visible only in a terminal: `npm run runs`, `show`, `approve`. That works for a developer, but not for the people the product is for (a support lead approving replies), and not for a demo. The interesting parts of this project (a run that pauses for a person, survives a restart and resumes; tools lighting up as the agent works) are hard to see in text.

## Goal

One page, from the sketch in `dashboard-rough-sketch.png`:

- **Approvals panel** (left): what's waiting for a decision, with the frozen arguments, approve / reject with a reason, and the approval-expiry setting.
- **Architecture canvas** (centre): the system's parts as draggable nodes. As a run works, the edge it's using lights up.
- **Chat** (right): start a run ("Triage CASE-1004" or a question) and watch it work: thinking, tool calls, pauses, answer.
- **Run drawer**: click any run to see its timeline, approvals and tool calls (what `npm run show` prints today).

It must look like a product a strong team would ship, not a tutorial dashboard.

Out of scope: sign-in (see decision 8), conversations with memory, editing CRM data from the UI, mobile layout.

## Decisions

| # | Decision | Chosen | Why |
|---|---|---|---|
| 1 | App shape | **API server ([Hono](https://hono.dev)) + React app built with Vite**, served by the same server: one container, one Cloud Run service | The agent needs a long-lived Node process (MCP server over stdio, open DB connections, live streams). A plain server fits that; Next.js route handlers are built around short requests and server rendering, which a logged-in tool doesn't need. |
| 2 | API | **Thin JSON layer over the functions the CLI already uses** (`listRuns`, `getRun`, `listEvents`, `listApprovals`, `decide`, `expireApprovals`, settings, `startRun`) | The rules live in one place. The CLI and the UI can't drift apart. |
| 3 | Live updates | **Server-Sent Events**, fed by **reading `run_events` for anything new about every 500ms, once per server** (not once per browser) | The browser only receives; actions are ordinary POSTs. SSE reconnects by itself and `Last-Event-ID` resumes exactly where it stopped. Reading the table works on PGlite and on Neon's pooled connection, and sees events written by *any* process (the worker, another instance). `LISTEN/NOTIFY` would be instant but needs a held-open direct connection: a later improvement. This also covers the "Live event stream" task. |
| 4 | Who runs the agent | **The server**, with the existing `localScheduler`: starting a run or deciding schedules an advance in the background. The server also runs the worker loop (sweep + expiry) | Same path as the CLI. On Cloud Run only `scheduleAdvance` changes (Cloud Tasks) and the sweep moves to Cloud Scheduler: already planned in the deploy task. |
| 5 | Canvas | **[React Flow](https://reactflow.dev)** | Dragging, zoom, edge routing and custom nodes for free. A hand-drawn SVG would mean rebuilding all of that. |
| 6 | Chat | **A run feed, not a conversation.** Each message starts a run; the panel streams it. A pause shows an inline card that links to the approval | That's how `npm run chat` already works (each question is its own run). Conversations with memory are a bigger change, for later. |
| 7 | Look | **Tailwind + a few Radix-based components (shadcn/ui)**, dark theme, a deliberate design direction set before building screens | Accessible primitives (dialogs, drawers, menus) without fighting a component library's look. |
| 8 | Sign-in | **None locally.** The approver's name is kept in the browser and recorded as `decided_by`. **Cloud Run: a shared password or Google IAP**, decided in the deploy task | Locally it's one person. A public deploy must not let anyone approve emails, so the deploy can't skip this. |
| 9 | Layout | `src/server/` (API) and `web/` (React app), **one `package.json`** | One install, one typecheck. `npm run dev` runs both; `npm run build` builds the static app the server sends. |

## How it works

```
 browser ──── GET /api/... (JSON) ─────────────▶ ┌──────────── server (Hono) ────────────┐
         ──── POST /api/runs, /decide ─────────▶ │ routes → same functions as the CLI     │
         ◀─── GET /api/events (SSE) ──────────── │ event hub: reads run_events every 500ms│
                                                 │ localScheduler → advanceRun            │──▶ Gemini
                                                 │ worker loop: expire + sweep            │──▶ MCP server → CRM, help center
                                                 └──────────────────┬─────────────────────┘
                                                                    ▼
                                                       Postgres: runs, approvals, run_events
```

### API

| Method | Path | Does |
|---|---|---|
| GET | `/api/runs?status=&limit=` | Recent runs, newest first |
| GET | `/api/runs/:id` | The run, its approvals and its timeline (`run_events`) |
| POST | `/api/runs` `{ task, readonly? }` | Start a run, schedule it, return it (`202`) |
| GET | `/api/approvals?status=pending` | Expires due approvals first (as `npm run runs` does), then lists them |
| POST | `/api/approvals/:id/decide` `{ decision, reason?, by }` | `decide()`; if the run resumes, schedule it. Errors map to `404` (not found), `409` (already decided), `410` (expired) |
| GET/PUT | `/api/settings/approval-expiry` `{ seconds }` | Same limits as the CLI (1 minute to 7 days) |
| GET | `/api/events` | SSE stream of every new `run_events` row: `id` = the row id, `event` = its type, `data` = `{ runId, ts, ...data }` |
| GET | `/api/health` | For Cloud Run |

Input is validated with zod (already a dependency). Responses use the same field names as the TypeScript types.

### The event stream

- **One stream for all runs.** The page needs everything anyway: the approvals panel refreshes on `approval_*` events, the canvas lights up on any run, the chat follows its own run. Filtering happens in the browser. Fine at this scale; per-run streams are an easy change later.
- **The hub** (`src/server/events.ts`) reads new `run_events` rows every 500ms, **only while at least one browser is connected,** and hands each to every open stream. A stream starts from now: the page loads the current state from the REST routes, the stream brings what changes.
- **Reconnects:** the browser sends `Last-Event-ID`. The stream signs up for live events first and holds them, replays the rows it missed from the table, then sends the held ones it didn't already replay (and later skips any live row the replay covered). Signing up after the replay would lose rows saved in between. Past 1,000 missed rows it sends `event: reset` instead, and the browser reloads its state.
- **A heartbeat comment every 15s**, so proxies and Cloud Run don't close an idle stream.
- **`bigserial` ids aren't in commit order.** An id is taken at INSERT, not at COMMIT: two runs saving at once can get 102 and 103, and 103 can commit first. A reader that remembers only "the last id I saw" would skip 102 forever. The hub keeps a cursor that only moves over ids it has sent: at a missing id it waits, and asks again next read (excluding the ids above it already sent, so nothing goes out twice). A missing id can also be a rolled-back insert that will never appear, so after 2s the hub stops waiting for it. Worth explaining in an interview.
- **Shutdown:** an SSE stream never ends on its own, and `server.close()` waits for open connections. On SIGTERM the server closes the hub first, which ends every stream.

### The page (step 4)

- **Design direction: "operations console".** Dark graphite, borders over shadows, Geist and Geist Mono (bundled, not loaded from Google). One accent, amber, means "a person is needed"; running is cyan, done green, rejected or failed red. Tokens are in `web/src/index.css`.
- **Data:** TanStack Query over the REST routes. One `EventSource` for the page (`web/src/lib/live.ts`): an event only marks data stale (`approval_*`, `run_paused`, `run_resumed` → the approvals list and that run), and the data is reloaded from the API. Repeated ids are dropped. A `reset` event, or a new connection after the browser gave up on one, reloads everything.
- **Approvals panel:** one group per turn (run + step), the soonest to expire first. A group with several approvals says the run resumes only when all are decided, and lists the writes held until then (from `writes_held`). A reply is shown as the email; other writes as fields. Decisions wait for the server; a 409 or 410 becomes a notice that stays until dismissed, and the list reloads.
- **The approver's name** is asked the first time it's needed (closing the dialog decides nothing), kept in `localStorage`, and changed from the top bar.
- **Dev and prod:** `npm run dev` runs the API and Vite (5173, forwarding `/api`). `npm run build` writes `dist/web`; `npm run serve` sends it when it exists (hashed assets cached for a year, `index.html` never), and any path outside `/api` gets `index.html`.

### What the chat shows

Each `model_call` event carries what the model said that turn (`text`, up to 2,000 characters), so the chat can show the agent's reasoning as it goes. The full final answer is on the run (`run_end` triggers a fetch).

### The chat and the run drawer (step 5)

- **The feed** shows the last 10 runs from anywhere (this page, the CLI, the evals), oldest first, so the newest sits above the input. Each run is the task as the person's message, then a card: the status, the latest thing the model said (the answer once it's finished), one chip per tool call (`✓ get_case`, `rejected · send_reply`, `held · update_case`), and, when paused, an amber bar whose **Review** scrolls the approvals panel to that turn. A `run_start` event marks the list stale, so runs started anywhere appear; every other event reloads only its own run.
- **Sending** posts `{ task, readonly }` to `/api/runs`; the input clears when the server accepts it, and an error is shown with the message kept. **Read-only** runs get no write tools at all.
- **Scrolling:** the feed stays at the bottom while cards grow, until the person scrolls up to read something older; a new run brings it back.
- **Answers are Markdown** (headings, bold, lists, `[KB-003]` citations), rendered with `react-markdown` in the cards (six lines) and the drawer (in full), and for the model's text too. It builds React elements, never `innerHTML`: HTML in an answer isn't rendered and `javascript:` links are removed, so text from a customer's message can't put markup on the page. Emails in the approvals panel stay plain text: they're shown exactly as they'll be sent.
- **The run drawer** opens from a card or an approval group: status, answer, approvals (who decided, and why), each tool call with its arguments and result, and the timeline in the same words as `npm run show`, with the model's text under each `model_call`. The run id is in the URL (`?run=run_x`, with `replaceState`, so it doesn't fill the browser's history): a link opens it directly.

### The canvas

Nodes: **Support lead → Agent loop**, then **Gemini**, **MCP server → CRM / Help center**, **Human approval**, **Run state (Postgres)** and **Audit log**. What lights up:

| Event | Lights |
|---|---|
| `run_start` | Support lead → Agent loop |
| `model_call` | Agent loop ↔ Gemini |
| `tool_call` (read) | Agent loop → MCP server → CRM, or → Help center for `search_knowledge_base` |
| `tool_call` (write, done) | Agent loop → MCP server → CRM |
| `approval_requested`, `writes_held`, `run_paused` | Human approval (pulses while waiting) |
| `approval_decided`, `run_resumed` | Human approval → Agent loop |
| every event | Run state, and Audit log ticks |

Two changes from the sketch: the Gemini edge is labelled "model call" (Gemini *returns* tool calls, it doesn't receive them), and "every write" becomes "customer-facing writes" (risk tiers). The Run state node is new: pausing is the point of the project.

Node positions can be dragged and are saved in the browser.

**As built (step 6):**

- **One run at a time.** The canvas follows the run open in the drawer; otherwise the newest run still going (queued, working or waiting); otherwise the newest run. The header says which ("Following run_x: paused at step 2, waiting for 2 approvals"), and the id opens the drawer. Lighting every run at once was noisy with several going.
- **No Audit log box.** Events are saved in Postgres next to the run (`run_events`), so the Run state box says "runs + events · postgres". `logs/audit.jsonl` still exists but isn't where the page reads from.
- **Flashes vs states.** Each event of the followed run lights the lines it used for about a second (`linesFor` in `web/src/lib/system.ts`; every event also lights Run state, since it's saved there). Overlapping events keep a shared line lit until the last ends (a count per line). What lasts (Agent loop working or paused, Human approval waiting, the call and token counts) comes from the same queries as the rest of the page, so it's right after a reload; a missed flash costs nothing.
- **Human approval counts everything waiting**, not only the followed run's, so it matches the approvals panel.
- **Motion:** lit lines get moving dashes, except for people whose system asks for reduced motion (`prefers-reduced-motion`), who get the colour only.
- **Loaded separately.** React Flow is about 90 kB gzipped, so the canvas is a lazy-loaded chunk (`React.lazy` in `App.tsx`): the approvals and chat, what a person acts on, arrive first (149 kB gzipped), and the diagram follows (88 kB), with a placeholder holding its place.
- **Drawn with React Flow 13** (`@xyflow/react`): each line leaves its box at its own point, and curves, so labels don't collide. Positions are saved in `localStorage` when a drag ends; **Reset layout** forgets them. A hidden list says the same in words for screen readers ("Help center: vector search (in use now)"), and tests read it, since jsdom can't lay out the drawing.

## Tests

- **API:** every route, with PGlite in memory and the fake model and tools (same pattern as `tests/cli.test.ts`), using Hono's `app.request()` (no port needed).
- **Event hub:** new rows reach a stream; `Last-Event-ID` replays what was missed; no query while nobody is connected; duplicates are dropped.
- **Components:** Vitest + Testing Library for the approvals panel (decide, reject with reason, expired error) and the run drawer.
- **End to end (step 7):** one Playwright test with the fakes (`npm run e2e`, `tests/e2e/`): start a run from the chat, see it pause, approve it (answering "Who's deciding?"), see it finish, then open the drawer and reload its link. `tests/e2e/server.ts` is the real API and the built page on a port, with PGlite in memory and the fake model, which picks its turn by how many model turns the conversation has, so every run gets the whole script. No retries: a flaky test should show. Runs in CI with Chromium; locally `PLAYWRIGHT_CHANNEL=msedge` uses an installed browser.

## Build order

Each step is reviewed before it's committed.

1. ✅ API server, read routes, tests
2. ✅ Write routes: start a run, decide, settings; the server's scheduler and worker loop
3. ✅ Event hub and `/api/events` (SSE), model text in `model_call`; tests
4. ✅ Web app shell, design direction, approvals panel
5. ✅ Chat panel and run drawer
6. ✅ Live architecture canvas
7. Polish, Playwright test, `docs/demo.md` and README screenshots

## Open questions

- **PGlite is one process at a time.** With the server running on local PGlite, the CLI can't open the database at the same time (it gets "database busy"). Fine for the UI demo; the multi-process demo uses Neon.
- **Per-run streams** if the single stream gets busy.
- **Sign-in** for the deployed demo (deploy task).
