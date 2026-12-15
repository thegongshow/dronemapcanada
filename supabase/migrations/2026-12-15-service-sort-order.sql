-- Provider-chosen service display order (Studio -> Services up/down).
-- Safe to re-run. Until this is run, reordering still works on the
-- reviewer's own device via a local fallback.
alter table public.services add column if not exists sort_order int;
