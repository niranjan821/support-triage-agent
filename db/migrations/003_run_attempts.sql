-- Retry limit for runs that keep failing (docs/design/pausable-runs.md, "Who picks up a run").
-- attempts: claims since the run last paused for approval. A pause resets it, so a long
--           run with many approvals is never punished for its normal resumes.
-- last_error: why the last attempt failed, if the runner lived long enough to say.
alter table runs add column attempts int not null default 0;
alter table runs add column last_error text;
