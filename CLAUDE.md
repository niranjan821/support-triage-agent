# Support Triage Agent

AI agent that triages support cases for Ledgerly, a fictional invoicing SaaS. It runs on TypeScript, Gemini tool calling, MCP tools over a SQLite CRM, and RAG over help-center articles in `data/kb/`. Every customer-facing write needs a human's approval. All companies, people and policies are sample data.

- `src/agent/`: system prompt and `runAgent`, the model interface (`model.ts`, Gemini), the tool interface (`tools.ts`, MCP), MCP client and legacy audit log (`logs/audit.jsonl`)
- `src/mcp/server.ts`: read and write tools exposed over MCP; writes dedupe by idempotency key (`_meta` names in `src/mcp/meta.ts`)
- `src/policy.ts`: risk-tier approval rules and guardrails, enforced in code
- `src/rag/`: embedding index and search
- `src/crm/`: SQLite repo and seed data
- `src/db/`: Postgres client for saved run state (Neon if `DATABASE_URL` is set, else PGlite in `data/pglite`, in memory in tests; a lock file keeps PGlite to one process) and the migration runner
- `db/migrations/`: numbered plain SQL files, applied in order
- `src/runs/`: saved runs (pausable, resumable): the agent loop `advanceRun`, approvals and `decide()`, expiry and the `sweep`, retry limit, status rules, leases and fenced saves. Design: `docs/design/pausable-runs.md`
- `src/cli.ts`, `src/cli/`: command line; each command takes a `CliContext` (db, output, connect) so tests run it with fakes. Demo: `docs/demo.md`
- `src/server/`: HTTP API (Hono) over the same functions as the CLI; `createApp({ db, deps, schedule })` builds it without a port, so tests use `app.request()` with the fakes. `main.ts` connects Gemini + MCP once (`src/agent/connect.ts`) and runs the scheduler and worker loop in the same process. `views.ts` keeps the model conversation and prompt out of responses. `events.ts` is the event hub behind `GET /api/events` (SSE): one reader of `run_events` per server, holding at gaps because ids commit out of order. Design: `docs/design/web-ui.md`
- `web/`: the React app (Vite, Tailwind, TanStack Query). `src/lib/live.ts` is the one event stream (events mark data stale, the API supplies it); `src/components/approvals/` the approvals panel, `src/components/chat/` the run feed and input, `src/components/run/` the run drawer (`?run=` in the URL), `src/components/system/` the live architecture canvas (React Flow; its rules in `src/lib/system.ts`). Tests next to the code (`*.test.tsx`, jsdom), with a fake `fetch` and `EventSource` (`src/test/helpers.tsx`)
- `tests/fakes.ts`: fake model and tools for testing the loop without an API key
- `tests/e2e/`: the Playwright test (`npm run e2e`): the built page and the real API on a port, with the fakes and PGlite in memory (`server.ts`)
- `evals/`: scenario evals (code checks plus an LLM judge), each driven through real pauses (`evals/pause.ts`: reopen everything, then approve, reject or expire per the case's `decide` rule); CI fails below an 85% pass rate

## Commands

```bash
npm install
cp .env.example .env          # needs a Gemini API key
npm run setup                 # seed CRM + migrate run-state DB + build KB index
npm run db:migrate            # apply new db/migrations/*.sql
npm run triage -- CASE-1004   # --readonly blocks writes; --detach leaves a pause waiting
npm run chat
npm run runs                  # runs + approvals waiting; npm run show -- run_x for one run
npm run approve -- apr_x      # npm run reject -- apr_x --reason "..."
npm run settings -- approval-expiry 2m
npm run worker                # sweep + advance until Ctrl+C (npm run sweep: one pass)
npm run dev                   # API + web app with hot reload: http://localhost:5173
npm run build                 # build the web app into dist/web (npm run serve then sends it)
npm run serve                 # API server on PORT (default 8787), with its own worker loop
npm run mcp                   # run the MCP server alone
npm run eval                  # npm run eval -- --only <name>
npm test                      # unit tests, no API key needed
npm run e2e                   # browser test with fakes (PLAYWRIGHT_CHANNEL=msedge to use an installed browser)
npm run typecheck             # server and web app
```

## Goal

It should look and behave like a production system: pausable runs with saved state, a web UI with a live architecture view, and deployable. Deployment target: GCP Cloud Run.

Design documents live in `docs/design/`. Read the relevant one before changing that area.

## Roadmap

High-level work is tracked in the Todoist project `triage-agent`. When starting or finishing a piece of work, update the matching task there (add a task for new high-level work, complete it when it's done and reviewed).
