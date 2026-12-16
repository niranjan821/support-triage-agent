# Demo: runs that pause, survive their process, and get taken over

About ten minutes. It shows that a run's state lives in the database, not in the process that started it.

## Before you start

- `npm run setup` has been run, and `.env` has a Gemini key.
- **Postgres for parts 2–4.** They run two processes at once (a worker plus your commands), and PGlite allows one at a time. Set `DATABASE_URL` and `DATABASE_URL_UNPOOLED` in `.env` (Neon's free tier is enough) and run `npm run db:migrate`. Part 1 works on PGlite too.
- **Optional, for a quick crash demo:** set `LEASE_SECONDS=15` in `.env` (the default is 60).

## 1. A run waits for a person, with no process holding it

```bash
npm run triage -- CASE-1004 --detach
```

The agent reads the case, the account and the help center, and drafts a reply. Sending the reply needs a human, so the run **pauses** and the command exits. If the model also set the priority in the same turn (a low-risk write, allowed by policy), that change is **held** with the reply: it runs only if you approve. It prints the approval id and the frozen arguments: exactly what will be sent if you approve.

```bash
npm run runs        # the run is awaiting_approval, its approval "expires in 23h 59m"
```

Nothing is running now. Close the terminal if you like.

```bash
npm run approve -- apr_xxxxxxxxxx
```

A new process records the decision with `decide()`, sees that it was the last open one, advances the run, sends the reply, and prints the summary.

```bash
npm run show -- run_xxxxxxxxxx
```

The timeline shows `run_paused → approval_decided → run_resumed`, and two `run_claimed` lines with **different process ids**: a different process finished the run than the one that started it.

**Point to make:** pausing releases the lease and saves the turn's progress (`pending_turn`) in the same transaction that inserts the approvals. The approval is a row, not a callback waiting in memory.

## 2. A worker picks up the work

Terminal A:

```bash
npm run worker
```

Terminal B:

```bash
npm run triage -- CASE-1002 --detach
npm run reject -- apr_xxxxxxxxxx --reason "Escalate to billing instead of replying"
```

`reject` resumes the run and tries to advance it. The worker sweeps every 10 seconds, so usually `reject` wins the claim; sometimes the worker does and `reject` says "another runner claimed it". Either way exactly one of them advances the run. That's the lease: claiming is one conditional `UPDATE`, so two runners can't both win.

`npm run show` shows the model was told `Rejected by approver: Escalate to billing…` and changed course.

## 3. An approval expires

```bash
npm run settings -- approval-expiry 1m
npm run triage -- CASE-1007 --detach
```

Wait a minute without deciding. Terminal A (the worker) prints `expired 1 approval`, then advances the run: the write doesn't happen, and the model is told the approval expired, so it explains what it would have done.

```bash
npm run approve -- apr_xxxxxxxxxx   # "Too late: … expired"
npm run settings -- approval-expiry 24h
```

**Point to make:** the deadline is fixed when the approval is created, so changing the setting never moves an approval someone is already looking at.

## 4. A runner crashes mid-run and another takes over

Stop the worker in terminal A (Ctrl+C). In terminal B, start a run and kill it partway through:

```bash
npm run triage -- CASE-1003 --detach   # press Ctrl+C after the first "→ get_case" line
```

The run is left `running`, holding a lease that nobody renews. Start the worker again:

```bash
# Terminal A
npm run worker
```

Once the lease runs out (15 or 60 seconds), the sweep finds the run, the new worker claims it, and it continues **from its last checkpoint**: finished tool calls aren't repeated, and a write that was interrupted is retried with the same idempotency key, so it happens once.

`npm run show` shows the second `run_claimed` with `attempt 2`. If a run keeps failing, the sweep gives up after 3 attempts and ends it as `failed` with the last error.

## Talking points

- State machine in Postgres: `queued → running → awaiting_approval → running → done`
- Leases with fencing tokens: a slow runner that wakes up after being replaced can't overwrite the new one's work
- At-least-once triggers plus idempotent claims and writes give an effectively-once result
- The worker is the local stand-in for Cloud Run: Cloud Scheduler calls the sweep, and Cloud Tasks delivers each advance
