# Design: pausable and resumable agent runs

**Status:** approved, not built yet · **Date:** 2026-12-09

## Problem

`runAgent()` in `src/agent/agent.ts` is one loop held in memory. When a write needs a human, it `await`s the approver (today a terminal prompt). The run only waits while the process is alive. If nobody answers, or the process restarts, the run is lost.

That is not acceptable for the target setup:

- **Approvers are not always there.** A run that needs a "yes" at 2 a.m. must wait until morning without holding a process open.
- **Cloud Run instances are stateless and disposable.** Memory and local disk are gone when an instance scales down, which happens all the time.
- **The web UI** (approvals panel, live architecture view) needs runs and approvals it can list and act on from any instance.

## Goal

A run is a record in the database that moves through states, with a checkpoint after every step. No code waits on a human. A decision is a database write that triggers the next step.

Out of scope for this change: the web UI, live event streaming, moving the CRM off SQLite, auth for approvers.

## Decisions

| # | Decision | Chosen | Why |
|---|---|---|---|
| 1 | Where state lives | **Neon (serverless Postgres)** in production, **PGlite** (Postgres running inside Node) in tests and local dev | Real Postgres, free tier, one SQL dialect everywhere. Chosen over Supabase: we only need Postgres, and Neon wakes itself on the next connection, where a Supabase free project pauses after a week and must be restored by hand. We use a plain Postgres driver, so moving to Supabase or Cloud SQL is a connection string. |
| 2 | What triggers a resume | **Direct call for now**, through `scheduleAdvance(runId)` | Simple to run locally. At deploy time only `scheduleAdvance` changes, to enqueue a Cloud Tasks job. |
| 3 | Grouping approvals | **One approval set per model turn** | Calls in one turn can't depend on each other's results, so it's safe to decide them together, and the approver sees the whole plan. |
| 4 | Approval expiry | **Configurable, default 24h**, changeable from the approver panel (and CLI). A change applies to **new** approvals only: `expires_at` is fixed when a set is created. | Lets the demo show what happens when an approval expires. Fixed deadlines mean an approver is never surprised by one moving. |
| 5 | Sector | **Finance** (deepen Ledgerly) | Not part of this change. Recorded here because it affects the sample data later. |

| 6 | Migrations | **Plain SQL files** in `db/migrations/` with a small runner that records applied files in a `schema_migrations` table | No extra tooling, and easy to explain. |
| 7 | CRM storage | Stays SQLite for now. **Moves into Neon as part of the deploy work.** | On Cloud Run each instance would otherwise have its own copy that resets. |

### Neon notes

- Cloud Run connects with Neon's **pooled connection string** (the host name with `-pooler`), because many short-lived instances would otherwise use up direct connections. Migrations use the direct (unpooled) string.
- Free-tier compute **shuts down after about 5 minutes idle and wakes on the next connection.** The first query after that is a little slower, nothing to do by hand.
- **Branching:** a full copy of the database in seconds. Later we can give each CI run or PR its own branch.
- Free-tier limits change. Check them when creating the project; a demo uses a tiny fraction.

## States

```
            ┌──────────── all approvals in the set decided ───────────┐
            ▼                                                         │
queued ─► running ──(a write needs a human)──► awaiting_approval ─────┘
            │
            └─► done | failed | step_limit | token_limit
```

- An **expired** approval counts as a rejection. The run continues and the model is told "approval expired after 24h with no decision".
- A run that can't continue safely (for example a tool it was offered has disappeared) ends `failed` with a reason.

## Data model

```sql
create table runs (
  id                  text primary key,
  task                text not null,
  mode                text not null,              -- full | readonly
  status              text not null,              -- see "States"
  step                int  not null default 0,
  contents            jsonb not null,             -- full Gemini conversation, incl. thought signatures
  pending_turn        jsonb,                      -- the paused turn: its calls and the results so far
  tool_calls          jsonb not null default '[]',
  total_tokens        int  not null default 0,
  suspected_injection boolean not null default false,
  prompt_version      text not null,
  tools_offered       text[] not null,
  answer              text,
  error               text,
  lease_owner         text,
  lease_until         timestamptz,
  version             int  not null default 0,    -- bumped on every save (optimistic lock)
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table approvals (
  id          text primary key,
  run_id      text not null references runs(id),
  step        int  not null,
  call_index  int  not null,                      -- position in the model turn
  call_id     text,                               -- Gemini function call id
  tool        text not null,
  args        jsonb not null,                     -- frozen: exactly what runs if approved
  warnings    jsonb not null default '[]',
  status      text not null default 'pending',    -- pending | approved | rejected | expired
  reason      text,                               -- optional, sent back to the model on reject
  decided_by  text,
  decided_at  timestamptz,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);

create table run_events (                         -- append-only; feeds the live UI later, replaces audit.jsonl
  id      bigserial primary key,
  run_id  text not null references runs(id),
  ts      timestamptz not null default now(),
  type    text not null,
  data    jsonb not null
);

create table settings (
  key        text primary key,                    -- e.g. approval_expiry_seconds
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
```

Emails and phone numbers in `run_events` are masked with `redactPii`, as in the audit log today.

## How a run moves

### `advanceRun(runId)`

The old loop becomes a function that **does as much as it can, saves, and returns**:

1. **Claim the lease:** `update runs set lease_owner = $me, lease_until = now() + 60s where id = $id and (lease_until is null or lease_until < now()) and status in ('queued', 'running')`. If no row changed, another worker has it: return.
2. **Reconnect to MCP** and load the tool list. If a tool in `tools_offered` is missing, end the run as `failed` (fail safe).
3. **Finish a paused turn first,** if `pending_turn` is set: run the approved calls with their frozen args, turn rejected and expired ones into error results (with the reason), settle the held low-risk writes (below), and send the whole turn's results to the model together.
4. **Loop over steps:** call the model, then save a checkpoint. Run reads, and low-risk writes allowed by policy, saving each result. If any call in the turn needs a human, the turn's low-risk writes are **held** instead of run, and:
   - insert one `approvals` row per call, all with the same `expires_at`
   - save `pending_turn` and set status `awaiting_approval`
   - release the lease and return. The process is now free and can even shut down.
5. **Finish:** on a final answer or a limit, save the status and answer, and release the lease.

The lease is renewed on every checkpoint, and by a heartbeat while a step runs, so a long step isn't taken over (see below).

**Turn progress (`pending_turn`).** The model's turn is saved *before* any tool runs. Each call then goes `pending → executing → done`, with a checkpoint after each: `executing` is saved only for writes, just before the write runs. When every call is `done`, all results go to the model as one message and `pending_turn` is cleared. A resume skips calls that are `done`, so:

- a crash right after the model answered resumes the tools **without calling the model again** (no double cost, no different second answer)
- a crash mid-turn runs only the calls left
- a read left `executing` is simply run again (reads are harmless)
- a write left `executing` may or may not have happened. If the tool dedupes by idempotency key, it's simply run again with the same key (see "The hard parts"). If it doesn't, the run ends `failed` with a clear reason instead of guessing.

**Errors are treated like crashes.** If something fails after all retries (e.g. the model API is down), `advanceRun` saves the message in `last_error`, releases the lease (so the sweep can retry at once) and throws; the run stays at its last checkpoint.

**Retry limit.** Every claim adds 1 to `runs.attempts`, and a pause resets it to 0, so the count is "attempts since the last pause". A long run with many approvals is never punished for its normal resumes; a run that fails at the same point every time stops. A run with `MAX_RUN_ATTEMPTS` (default 3) attempts can't be claimed; the sweep ends it as `failed` with "Gave up after 3 attempts: <last error>" (or "the runner stopped without reporting an error" if it died silently). Counting since the last *checkpoint* instead would loop: a run that saves `executing` and then crashes would reset itself every time.

### Leases and fencing

A lease is a lock with an expiry, stored on the run (`lease_owner`, `lease_until`). Only the lease holder may advance a run.

- **Taking it is one atomic statement.** The `update ... where lease is free` in step 1 checks and takes in one go. Postgres locks the row while it checks the `where`, so when two workers race, the second one re-checks after the first commits, finds the lease taken, and gets 0 rows. A separate `select` then `update` would leave a gap where both see "free".
- **It expires because workers die.** If a Cloud Run instance is killed mid-step, nobody releases its lease. After `lease_until` passes, the sweep (or the next trigger) can take the run over and continue from the last checkpoint.
- **It's renewed on every checkpoint, and by a heartbeat in between.** One model call can take minutes with retries and fallbacks, longer than the lease. So while a step runs, a timer renews the lease every third of its length (20s for a 60s lease): `update runs set lease_until = now() + 60s where id = $id and lease_owner = $me`. The heartbeat **doesn't bump `version`**: a heartbeat isn't a save, and bumping it would make the runner's own next save fail its fence. If a heartbeat finds the lease gone, it cancels the step through an `AbortController` (the signal reaches the model call and the tool call), and the runner stops without saving.
- **The owner is unique per claim** (`<host>-<pid>:<random>`), not per process. If one process ends up with two attempts at the same run (a stale one and a new one), they still count as different owners, so the heartbeat's owner check is enough.
- **It's released on pause or finish,** so the next worker doesn't wait for it to run out.
- **Times come from the database (`now()`), never from the worker's clock,** so instances with drifting clocks still agree.

**Fencing: a worker that is slow, not dead.** A lease alone isn't enough:

```
10:00:00  A takes the lease and calls Gemini
10:00:05  A's process freezes (long GC pause, CPU starved by Cloud Run)
10:01:00  A's lease runs out
10:01:05  B takes the lease and advances the run to step 4
10:01:30  A wakes up, finishes its old step 3 and saves: it would overwrite B's step 4
```

A doesn't know it lost the lease. So **every save is fenced**: it only applies if the worker still owns the run *and* the run hasn't changed since it was loaded.

```sql
update runs set contents = $contents, step = $step, version = version + 1, ...
where id = $id and lease_owner = $me and version = $loadedVersion;
```

0 rows means the lease was lost: the worker throws `LeaseLostError`, drops its work and stops. `version` is the **fencing token**: the database turns away the stale worker, without trusting the worker's own sense of time.

The lease can't stop stale A from having already *run a write* before its save was turned away. That gap is covered by **idempotency keys** (see "The hard parts"): when B retries the same call, the CRM returns the stored result instead of writing again. The lease prevents most double work; idempotency covers what the lease can't.

### Who picks up a run

- **A run has no permanent owner.** The lease is held only while a runner is advancing it, and it is released on pause. A run awaiting approval has no owner. After `decide()`, whichever runner gets the trigger claims the free lease. All the state it needs is in the database, and the runner that paused it may no longer exist.
- **A failed claim means someone else is advancing it right now** (for example duplicate triggers from `decide()` and the sweep). The loser exits; the winner reads the latest state, so nothing is lost.
- **Nothing happens by itself when a lease expires.** Something must come looking:
  - **Sweep (safety net):** finds runs in `queued` or `running` whose lease is empty or expired, and calls `scheduleAdvance` for each. Locally: on server start and on a timer. On Cloud Run: **Cloud Scheduler** calls `/internal/sweep` every few minutes (an in-process timer gets little CPU between requests).
  - **Cloud Tasks retries (main path once deployed):** if the runner handling a task dies, the task doesn't succeed and Cloud Tasks retries it. The minimum retry backoff is set longer than the lease, so the retry finds it expired and claims it.
  - Worst-case recovery is about lease length + sweep interval (e.g. 60s + 5 min).
- **Triggers are at-least-once.** `decide()`, the sweep and retries may all fire for the same run. The claim makes repeats harmless, so we never need "exactly once" delivery.

**Why not a database row lock (`select ... for update`)?** A row lock lasts only as long as its transaction, on one connection. Holding a transaction open across a 5–30s model call would tie up a connection per active run (Neon's pooler wants short transactions) and block other work. A lease is just data in a row: no open connection needed, it works across instances, and it clears itself when a worker dies.

### Deciding

`decide(approvalId, decision, { by, reason })` runs in one transaction:

1. Lock the run's row (`select ... for update`). Without it, two people deciding the last two approvals at the same moment could each still see the other's as `pending` (neither has committed yet), and neither would resume the run.
2. `update approvals set status = $decision, ... where id = $id and status = 'pending' and expires_at > now()`. Zero rows means someone already decided or it expired: report that and stop.
3. If no approval in this run's set is still `pending`: set the run to `running` (bumping its version) and return `runResumed: true`. The caller then calls `scheduleAdvance(runId)`, after the commit, so the runner sees the decision. (`decide()` stays a pure database function: the CLI wrapper advances the run itself, and the server will call `scheduleAdvance`.)

The reason is optional. The model gets `Rejected by approver: <reason>` or `(no reason given)`, and an approved call runs with the args frozen in its approval row.

**Who asks the human.** `advanceRun` never waits for a person: it pauses. In-process callers (the CLI and the evals, through `runAgent`/`driveRun`) see the pause, ask their approver about each pending approval and record the answers with `decide()`, the same path the approval panel will use. Without an approver, `runAgent` returns the run still `awaiting_approval`.

**Low-risk writes in a paused turn are held until the decision.** Reads still run before the pause. A low-risk write (`update_case`) in a turn that waits for a person is marked `held` and saved in `pending_turn`, without an approval row of its own. On resume, held writes are settled in their place in the turn:

- every approval in the turn was approved: they run (checked against policy again, in case a read in the turn flagged an injection; if so they go to a person)
- any was rejected or expired: they're **skipped**, and the model gets *"Not done: held until the other actions in this step were decided, and one was rejected or expired. Call it again only if it still makes sense without them."*

*Why:* the model asks for a turn's calls as one plan. The first version ran low-risk writes before the pause, because each was safe on its own. The step 8 eval showed the cost: in `approval-expires`, `update_case(status: "escalated")` ran, then the escalation it belonged to expired, and the CRM said "escalated" for an escalation that never happened. Holding the writes means nothing in a plan changes the CRM until a person has decided, and if part of the plan is refused, the model re-plans the rest. The `writes_held` event shows held writes in the run timeline. Turn calls gain two states: `pending → held → executing → done`, or `held → done` as `skipped`.

### Expiry

Cloud Run scales to zero, so there's no always-on timer. Expiry is enforced **lazily** plus a **sweep**:

- `expireApprovals()` marks overdue `pending` approvals as `expired` and resumes each run whose turn is now settled. It takes the same run row lock as `decide()`, so an expiry and a last-second click on the same run take turns. "Resume once nothing in the set is pending" lives in one helper shared by both.
- It's an explicit call, not hidden inside `listApprovals()` (a read that secretly writes is surprising). The approvals panel and CLI call it before listing, so an expired approval shows as expired the moment anyone looks. `decide()` already refuses an overdue approval.
- `sweep()` (`src/runs/sweep.ts`): expire approvals, give up on runs out of attempts, then `schedule` every `queued`/`running` run with no lease or an expired one. It runs on server start and on a timer locally, and from Cloud Scheduler in production (for example every 5 minutes).
- On resume, an expired call reaches the model as "Not done: the approval expired before anyone decided" and the run continues.

The expiry setting is stored in `settings.approval_expiry_seconds` (default `86400`, allowed 1 minute to 7 days; `src/runs/settings.ts`). The approver panel has a control with presets (1 min, 5 min, 1 h, 24 h) and a custom value. CLI: `npm run settings -- approval-expiry 2m`.

## The hard parts

1. **Several tool calls in one turn.** Gemini expects all of a turn's results back in one message. We run the auto calls right away and save their results in `pending_turn`, then pause on the calls that need approval as a single set.
2. **Never running a write twice.** If the process crashes after `send_reply` ran but before the checkpoint saved, a resume would send the email again. Idempotency keys make the retry safe:
   - Each write call gets the key `runId:step:callIndex`: the same for every attempt at that call, different for every other call.
   - It travels in the MCP request's `_meta` (`ledgerly/idempotencyKey`), not in the arguments: the model never sees or controls it, and the arguments stay exactly what the approver saw.
   - The CRM server checks the key, does the write and saves the key with its result in the `idempotency_keys` table, **all in one SQLite transaction** (`BEGIN IMMEDIATE`, so two servers can't both see a new key). A crash leaves all of it or none, so "no saved key" really means "not written".
   - Same key, same call: no write, the saved result comes back marked `replayed: true`. Same key, different arguments (hashed over canonical JSON, since jsonb doesn't keep key order): refused, because that's a bug, not a retry.
   - **Tools opt in.** A write tool lists `_meta: { "ledgerly/idempotent": true }`. Only then does the agent retry a write left `executing`; for any other tool it still stops safely. The agent can connect to other MCP servers, and a tool that ignored the key would write twice.
   - The CRM deletes its own keys after 8 days (longer than the 7-day maximum approval wait, plus retries), at startup and once a day. The keys live in the CRM's database, so the agent doesn't reach into it, and no "cleanup" tool is exposed where the model could see it.
   - **Real email is outside the transaction.** Our `send_reply` only writes to the CRM. A real one would use an **outbox**: the transaction saves an "email to send" row, and a separate sender delivers it using the email provider's own idempotency key.
3. **Races.** Two approvers clicking at once: the conditional update in `decide()` lets only one win. Two instances resuming the same run: the lease lets only one advance it.
4. **Stale approvals.** Before running an approved write, check the case is still open. If it isn't, return an error result to the model instead of writing.
5. **Restarts.** The MCP connection isn't saved; it reconnects on every `advanceRun`. `sweep()` also picks up runs left `running` with an expired lease (the worker died) and schedules them again.
6. **Changing code under a paused run.** Each run stores its exact `system_prompt` (with `prompt_version`, a hash of it) and `tools_offered`, and keeps using them when resumed. If a tool it was offered has disappeared, the run fails safe.

## CLI (before the web UI exists)

```bash
npm run triage -- CASE-1004 [--detach]   # start a run; at a pause, ask here, or leave it waiting
npm run runs                             # recent runs, and the approvals waiting with "expires in"
npm run show -- run_x                    # one run's approvals and timeline (from run_events)
npm run approve -- apr_x [--by alice]
npm run reject  -- apr_x --reason "too vague"
npm run settings -- approval-expiry 2m   # with no value: show it
npm run sweep                            # one pass of the sweep, advancing what it finds
npm run worker                           # sweep every WORKER_INTERVAL_SECONDS (10) until Ctrl+C
```

- **`triage` at a pause:** in a terminal it asks right away (and asks for an optional reason on reject). With `--detach`, or when input isn't a terminal (piped, CI), it leaves the run `awaiting_approval` and exits: leaving it waiting is safer than reading an answer from input that was never meant for the question.
- **`approve`/`reject`** go through `decide()`, the same call the panel will make. If it was the turn's last open decision, the command advances the resumed run itself and prints what it does. If a worker is running too, the two race for the claim and the lease lets exactly one have it (`approve` then says another runner has it).
- **`runs`, `show` and `approve`** call `expireApprovals()` first, so an overdue approval never shows as waiting.
- **`worker`** is the local stand-in for Cloud Scheduler + Cloud Tasks: one process sweeps and advances. Ctrl+C (or SIGTERM, which Cloud Run sends) stops new work and lets runs in progress finish; a second Ctrl+C stops at once, leaving the lease to run out.
- **Every claim writes a `run_claimed` event** (owner and attempt) in the same statement as the claim (a data-modifying CTE), so the timeline shows which process advanced each part of a run, and a takeover after a crash is visible.
- **One process at a time on PGlite.** PGlite keeps its files in one folder with no lock of its own, so two processes would corrupt it. `openDb` takes a lock file (`data/pglite.lock`, holding the pid) and refuses a second process with a clear error; a lock left by a dead process is taken over. Running a worker next to other commands needs Postgres (`DATABASE_URL`, Neon).

Code: `src/cli.ts` parses arguments and wires in Gemini and MCP; each command is in `src/cli/` and takes a `CliContext` (database, output, `connect()`), so tests run the commands against PGlite in memory with the fakes.

**Demo:** `docs/demo.md`.

## Code layout

```
db/migrations/001_runs.sql
db/migrations/002_run_system_prompt.sql
db/migrations/003_run_attempts.sql   attempts + last_error, for the retry limit
src/db/client.ts          Postgres driver (Neon) or PGlite, chosen by env
src/runs/types.ts         Run and RunStatus types
src/runs/state.ts         allowed status changes
src/runs/store.ts         load/save runs, leases, events
src/runs/advance.ts       advanceRun: the step loop, turn progress, heartbeat
src/runs/approvals.ts     insertApprovals, decide, expireApprovals
src/runs/settings.ts      approval expiry setting
src/runs/sweep.ts         sweep: expire, give up, schedule stuck runs
src/runs/schedule.ts      scheduleAdvance: in-process now, Cloud Tasks later
src/cli.ts                argument parsing; wires in Gemini + MCP
src/cli/                  one file per command (triage/chat, runs/show, approve/reject, settings, sweep/worker)
src/agent/agent.ts        system prompt, startRun, runAgent (advance until done, for CLI and evals)
src/agent/model.ts        ModelClient interface + Gemini implementation
src/agent/tools.ts        ToolExecutor interface + MCP implementation
```

## Tests

A fake model and fake CRM, so no API key is needed:

- pause, then resume with a **new store instance** (proves state really persisted)
- crash after a write and before the checkpoint: the retry uses the same key and the write happens once (agent tests with a deduping fake; CRM tests for the transaction; a real MCP client/server round trip for `_meta`)
- two `decide()` calls racing on the same approval: one wins
- two `advanceRun()` calls racing on the same run: one advances
- approval expires: `decide()` refuses it; `expireApprovals` marks it expired, the model gets the expiry message and the run continues; halfway through a set, decided ones keep their decision
- the sweep schedules exactly the runs nobody is advancing (crashed, never started, resumed but not advanced) and leaves live leases and waiting runs alone
- a run that keeps failing is retried, then given up after 3 attempts with its last error; a pause resets the count
- mixed set: one approved, one rejected with a reason
- CLI commands against PGlite with the fakes: listing, approve/reject (including too late, already decided, and a worker winning the claim), `--detach`, settings validation, the worker stopping cleanly, the PGlite lock
- evals with the real model (`evals/pause.ts`): every case runs through real pauses, closing and reopening the database, MCP connection and model client before each decision, with a hard check that it resumed (`run_paused`, `run_resumed`, one more `run_claimed` than pauses). Each case's `decide` rule approves, rejects with a reason, or lets an approval expire. Two cases test those answers: `reject-with-reason` and `approval-expires`. For every refused write, hard checks confirm it was never asked for again and never reached the CRM. The judge sees each action's approval status.

## Build order

1. ✅ Migration, `src/db/client.ts` with PGlite for tests (Neon project created at demo/deploy time)
2. ✅ `store.ts` (claim, fenced saves, pause/finish, events) and the status rules in `state.ts`, tested against PGlite
3. ✅ Loop moved into `advanceRun` behind model and tool interfaces (fakes in tests, Gemini and MCP for real), heartbeat, runs keep their system prompt (migration 002); CLI and evals unchanged
4. ✅ Approval sets, `decide()`, rejection reasons; a real pause (`awaiting_approval`, lease released) and resume; the CLI and evals answer approvals through `decide()`
5. ✅ Idempotency keys in the MCP write tools; interrupted writes are retried with the same key (tools that opt in)
6. ✅ Expiry, settings and sweep; retry limit (migration 003); the CRM deletes idempotency keys after 8 days
7. ✅ CLI commands (`runs`, `show`, `approve`, `reject`, `settings`, `sweep`, `worker`, `triage --detach`), `run_claimed` events, PGlite lock, `docs/demo.md`
8. ✅ Pause/resume eval: all cases through real pauses, plus `reject-with-reason` and `approval-expires`

## Open questions

None right now. Earlier ones are answered in "Decisions" (rows 4, 6 and 7).
