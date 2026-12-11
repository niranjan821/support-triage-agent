-- Runs keep the exact system prompt they started with, so a run paused for
-- hours isn't continued under a prompt that changed in the meantime.
-- prompt_version becomes a hash of this text (set by the store).
alter table runs add column system_prompt text not null default '';
alter table runs alter column system_prompt drop default;
