-- Saved state for pausable, resumable agent runs.
-- Design: docs/design/pausable-runs.md

create table runs (
  id                  text primary key,
  task                text not null,
  mode                text not null check (mode in ('full', 'readonly')),
  status              text not null check (status in (
                        'queued', 'running', 'awaiting_approval',
                        'done', 'failed', 'step_limit', 'token_limit')),
  step                int  not null default 0,
  contents            jsonb not null,              -- full Gemini conversation, incl. thought signatures
  pending_turn        jsonb,                       -- the paused turn: its calls and the results so far
  tool_calls          jsonb not null default '[]',
  total_tokens        int  not null default 0,
  suspected_injection boolean not null default false,
  prompt_version      text not null,
  tools_offered       text[] not null,
  answer              text,
  error               text,
  lease_owner         text,                        -- which worker is advancing the run
  lease_until         timestamptz,
  version             int  not null default 0,     -- bumped on every save (optimistic lock)
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index runs_status_idx on runs (status);

create table approvals (
  id          text primary key,
  run_id      text not null references runs(id),
  step        int  not null,
  call_index  int  not null,                       -- position in the model turn
  call_id     text,                                -- Gemini function call id
  tool        text not null,
  args        jsonb not null,                      -- frozen: exactly what runs if approved
  warnings    jsonb not null default '[]',
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'expired')),
  reason      text,                                -- optional, sent back to the model on reject
  decided_by  text,
  decided_at  timestamptz,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now(),
  unique (run_id, step, call_index)                -- a retried pause can't create the same approval twice
);
create index approvals_run_idx on approvals (run_id);
create index approvals_pending_expiry_idx on approvals (expires_at) where status = 'pending';

-- Append-only. Feeds the live UI later and replaces logs/audit.jsonl.
create table run_events (
  id      bigserial primary key,
  run_id  text not null references runs(id),
  ts      timestamptz not null default now(),
  type    text not null,
  data    jsonb not null
);
create index run_events_run_idx on run_events (run_id, id);

create table settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
insert into settings (key, value) values ('approval_expiry_seconds', '86400');
