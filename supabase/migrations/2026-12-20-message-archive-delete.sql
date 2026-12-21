-- Drone Map Canada — archive/delete own message views (2026-12-20)
-- My Messages: per-user archived_at/deleted_at on the participant
-- row, so archiving/deleting only affects your own view; the
-- other person keeps their copy and a new message resurfaces it.
-- Pilot inquiries: per-user view rows for pilot/admin/desk.
-- Idempotent. Run in Supabase SQL Editor. Expect 5 rows, ok=true.
create extension if not exists pgcrypto;
do $$ begin
  if to_regclass('public.message_participants') is not null then
    alter table public.message_participants
      add column if not exists archived_at timestamptz,
      add column if not exists deleted_at timestamptz;
  end if;
end $$;
create table if not exists public.pilot_inquiry_views (
  user_id uuid not null references public.profiles (id) on delete cascade,
  inquiry_id uuid not null references public.pilot_inquiries (id) on delete cascade,
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (user_id, inquiry_id)
);
alter table public.pilot_inquiry_views
  add column if not exists archived_at timestamptz,
  add column if not exists deleted_at timestamptz,
  add column if not exists created_at timestamptz not null default now();
alter table public.pilot_inquiry_views enable row level security;
revoke all on public.pilot_inquiry_views from anon, authenticated;
grant all on public.pilot_inquiry_views to service_role;
do $$ begin
  if to_regclass('public.message_participants') is not null then
    grant all on public.message_participants to service_role;
  end if;
end $$;
notify pgrst, 'reload schema';
select 'participants_archived_column' as check_name,
  exists (select 1 from information_schema.columns
    where table_schema='public' and table_name='message_participants'
      and column_name='archived_at') as ok
union all select 'participants_deleted_column',
  exists (select 1 from information_schema.columns
    where table_schema='public' and table_name='message_participants'
      and column_name='deleted_at')
union all select 'pilot_inquiry_views_table',
  to_regclass('public.pilot_inquiry_views') is not null
union all select 'pilot_inquiry_views_no_anon',
  not has_table_privilege('anon','public.pilot_inquiry_views','select')
union all select 'pilot_inquiry_views_service_role',
  has_table_privilege('service_role','public.pilot_inquiry_views','select');
