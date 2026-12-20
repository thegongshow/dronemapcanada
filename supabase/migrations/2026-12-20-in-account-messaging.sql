-- Drone Map Canada — in-account messaging + notifications (V3 RERUN 2026-12-20)
-- V3 marker: if this header is not visible in the editor, you are running
-- a cached/old copy — delete the untitled query and paste this file fresh.
-- V3 hardening vs V2: every required column is ADD COLUMN IF NOT EXISTS
-- before any index is created (so conversation_id can never be missing at
-- index time even if a legacy rename is blocked), renames are wrapped in
-- exception handlers, and unique indexes cannot fail the script.
-- 2026-12-20 first run failed: column "conversation_id" does not exist.
-- Cause: a legacy table (likely public.messages from an earlier schema)
-- already existed with different columns, so CREATE TABLE IF NOT EXISTS
-- skipped it and the index on conversation_id failed. Partial state is
-- unknown, so this version is fully idempotent and safe after a partial
-- failure:
--   * Any messaging table that exists but is missing required columns is
--     renamed to <table>_legacy_20261220 (data preserved, never dropped)
--     and recreated with the correct schema.
--   * Tables already correct (partial run) are kept; missing columns are
--     added, indexes/constraints are guarded.
-- Run in Supabase SQL Editor. Expect 8 rows, ok = true.
-- All access is server-side (service role) via /api/claim-provider msg_*.

create extension if not exists pgcrypto;

alter table public.profiles
  add column if not exists accept_provider_messages boolean not null default false;

-- Preserve incompatible legacy tables instead of failing on them.
do $$
declare
  spec record;
  missing int;
  backup text;
  n int;
begin
  for spec in
    select * from (values
      ('message_conversations', array['id','kind','provider_user_id','province','created_by','last_message_at','created_at']),
      ('message_participants',  array['conversation_id','user_id','role_label','last_read_at','created_at']),
      ('messages',              array['id','conversation_id','sender_id','sender_role','body','created_at']),
      ('message_blocks',        array['blocker_id','blocked_id','created_at']),
      ('message_reports',       array['id','conversation_id','message_id','reporter_id','reason','created_at']),
      ('notifications',         array['id','user_id','kind','title','body','link','dedupe_key','read_at','created_at'])
    ) as t(tbl, cols)
  loop
    if to_regclass('public.' || spec.tbl) is not null then
      select count(*) into missing
      from unnest(spec.cols) as c(col)
      where not exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = spec.tbl
          and column_name = c.col);
      if missing > 0 then
        backup := spec.tbl || '_legacy_20261220';
        n := 1;
        while to_regclass('public.' || backup) is not null loop
          n := n + 1;
          backup := spec.tbl || '_legacy_20261220_' || n;
        end loop;
        begin
          execute format('alter table public.%I rename to %I', spec.tbl, backup);
          raise notice 'Renamed incompatible legacy table % to % (% required columns missing)',
            spec.tbl, backup, missing;
        exception when others then
          raise notice 'Could not rename legacy % (%); will add missing columns in place',
            spec.tbl, sqlerrm;
        end;
      end if;
    end if;
  end loop;
end $$;

create table if not exists public.message_conversations (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'admin' check (kind in ('admin','provider')),
  provider_user_id uuid references public.profiles (id) on delete cascade,
  province text references public.provinces (code),
  created_by uuid references public.profiles (id) on delete set null,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
alter table public.message_conversations
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists kind text not null default 'admin',
  add column if not exists provider_user_id uuid references public.profiles (id) on delete cascade,
  add column if not exists province text references public.provinces (code),
  add column if not exists created_by uuid references public.profiles (id) on delete set null,
  add column if not exists last_message_at timestamptz not null default now(),
  add column if not exists created_at timestamptz not null default now();
do $$ begin
  create unique index if not exists message_conversations_admin_provider_uq
    on public.message_conversations (provider_user_id) where kind = 'admin';
exception when others then
  raise notice 'admin unique index skipped: %', sqlerrm;
end $$;
create index if not exists message_conversations_last_idx
  on public.message_conversations (last_message_at desc);
do $$ begin
  create unique index if not exists message_conversations_provider_pair_uq
    on public.message_conversations
    (least(provider_user_id, created_by), greatest(provider_user_id, created_by))
    where kind = 'provider';
exception when others then
  raise notice 'provider pair unique index skipped: %', sqlerrm;
end $$;

create table if not exists public.message_participants (
  conversation_id uuid not null references public.message_conversations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  role_label text,
  last_read_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
alter table public.message_participants
  add column if not exists conversation_id uuid,
  add column if not exists user_id uuid,
  add column if not exists role_label text,
  add column if not exists last_read_at timestamptz,
  add column if not exists created_at timestamptz not null default now();

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.message_conversations (id) on delete cascade,
  sender_id uuid references public.profiles (id) on delete set null,
  sender_role text,
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
alter table public.messages
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists conversation_id uuid,
  add column if not exists sender_id uuid,
  add column if not exists sender_role text,
  add column if not exists body text,
  add column if not exists created_at timestamptz not null default now();
create index if not exists messages_conversation_idx
  on public.messages (conversation_id, created_at);
create index if not exists messages_sender_idx
  on public.messages (sender_id, created_at desc);

create table if not exists public.message_blocks (
  blocker_id uuid not null references public.profiles (id) on delete cascade,
  blocked_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id)
);
create table if not exists public.message_reports (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid references public.message_conversations (id) on delete set null,
  message_id uuid references public.messages (id) on delete set null,
  reporter_id uuid references public.profiles (id) on delete set null,
  reason text,
  created_at timestamptz not null default now()
);

alter table public.message_blocks
  add column if not exists blocker_id uuid,
  add column if not exists blocked_id uuid,
  add column if not exists created_at timestamptz not null default now();
alter table public.message_reports
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists conversation_id uuid,
  add column if not exists message_id uuid,
  add column if not exists reporter_id uuid,
  add column if not exists reason text,
  add column if not exists created_at timestamptz not null default now();

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null default 'info',
  title text not null,
  body text,
  link text,
  dedupe_key text not null,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, dedupe_key)
);
alter table public.notifications
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists user_id uuid,
  add column if not exists kind text default 'info',
  add column if not exists title text,
  add column if not exists dedupe_key text,
  add column if not exists body text,
  add column if not exists link text,
  add column if not exists read_at timestamptz,
  add column if not exists created_at timestamptz not null default now();
create index if not exists notifications_user_idx
  on public.notifications (user_id, created_at desc);

alter table public.message_conversations enable row level security;
alter table public.message_participants enable row level security;
alter table public.messages enable row level security;
alter table public.message_blocks enable row level security;
alter table public.message_reports enable row level security;
alter table public.notifications enable row level security;
revoke all on public.message_conversations, public.message_participants,
  public.messages, public.message_blocks, public.message_reports,
  public.notifications from anon, authenticated;
grant all on public.message_conversations, public.message_participants,
  public.messages, public.message_blocks, public.message_reports,
  public.notifications to service_role;

-- Verification: expect 8 rows, ok = true (checks columns, not just tables).
select 'conversations_table' as check_name,
  exists (select 1 from information_schema.columns
          where table_schema='public' and table_name='message_conversations'
            and column_name='provider_user_id') as ok
union all select 'participants_table',
  exists (select 1 from information_schema.columns
          where table_schema='public' and table_name='message_participants'
            and column_name='conversation_id')
union all select 'messages_table',
  exists (select 1 from information_schema.columns
          where table_schema='public' and table_name='messages'
            and column_name='conversation_id')
union all select 'blocks_reports_tables',
  to_regclass('public.message_blocks') is not null
  and to_regclass('public.message_reports') is not null
union all select 'accept_provider_messages_column',
  exists (select 1 from information_schema.columns
          where table_schema='public' and table_name='profiles'
            and column_name='accept_provider_messages')
union all select 'admin_thread_unique_index',
  exists (select 1 from pg_indexes where schemaname='public'
          and indexname='message_conversations_admin_provider_uq')
union all select 'notifications_table',
  exists (select 1 from information_schema.columns
          where table_schema='public' and table_name='notifications'
            and column_name='dedupe_key')
union all select 'provider_pair_unique_index',
  exists (select 1 from pg_indexes where schemaname='public'
          and indexname='message_conversations_provider_pair_uq');
