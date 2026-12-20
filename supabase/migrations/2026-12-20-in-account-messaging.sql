-- Drone Map Canada — in-account messaging + notifications
-- (Phase 1: provider <-> admin; Phase 2: provider <-> provider
-- directory with opt-in; bell = notifications centre)
-- Run in Supabase SQL Editor. Idempotent; safe to re-run.
-- Phase 2 ready: kind='provider' conversations + participants +
-- profiles.accept_provider_messages opt-in (default OFF) are created
-- now so the provider directory needs no schema rework later.
-- All access is server-side (service role) via /api/claim-provider
-- msg_* actions; RLS on with no anon/authenticated grants.

create extension if not exists pgcrypto;

alter table public.profiles
  add column if not exists accept_provider_messages boolean not null default false;

create table if not exists public.message_conversations (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'admin' check (kind in ('admin','provider')),
  -- Phase 1: the provider this admin thread belongs to.
  provider_user_id uuid references public.profiles (id) on delete cascade,
  province text references public.provinces (code),
  created_by uuid references public.profiles (id) on delete set null,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
-- One admin thread per provider.
create unique index if not exists message_conversations_admin_provider_uq
  on public.message_conversations (provider_user_id) where kind = 'admin';
create index if not exists message_conversations_last_idx
  on public.message_conversations (last_message_at desc);

create table if not exists public.message_participants (
  conversation_id uuid not null references public.message_conversations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  role_label text, -- provider | platform_admin | province_admin (display/audit)
  last_read_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.message_conversations (id) on delete cascade,
  sender_id uuid references public.profiles (id) on delete set null,
  sender_role text, -- provider | platform_admin | province_admin | candidate
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index if not exists messages_conversation_idx
  on public.messages (conversation_id, created_at);
create index if not exists messages_sender_idx
  on public.messages (sender_id, created_at desc);

-- Phase 2 guardrails, created now.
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

alter table public.message_conversations enable row level security;
alter table public.message_participants enable row level security;
alter table public.messages enable row level security;
alter table public.message_blocks enable row level security;
alter table public.message_reports enable row level security;
revoke all on public.message_conversations, public.message_participants,
  public.messages, public.message_blocks, public.message_reports
  from anon, authenticated;
grant all on public.message_conversations, public.message_participants,
  public.messages, public.message_blocks, public.message_reports
  to service_role;


-- One provider thread per pair (either orientation).
create unique index if not exists message_conversations_provider_pair_uq
  on public.message_conversations
  (least(provider_user_id, created_by), greatest(provider_user_id, created_by))
  where kind = 'provider';

-- Notifications centre (bell): derived server-side from messages,
-- bookings, onboarding and admin notices; dedupe_key keeps one row
-- per event so read state sticks.
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null default 'info', -- message | booking | onboarding | admin
  title text not null,
  body text,
  link text,
  dedupe_key text not null,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, dedupe_key)
);
create index if not exists notifications_user_idx
  on public.notifications (user_id, created_at desc);
alter table public.notifications enable row level security;
revoke all on public.notifications from anon, authenticated;
grant all on public.notifications to service_role;

-- Verification: expect 8 rows, ok = true.
select 'conversations_table' as check_name,
  to_regclass('public.message_conversations') is not null as ok
union all select 'participants_table',
  to_regclass('public.message_participants') is not null
union all select 'messages_table',
  to_regclass('public.messages') is not null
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
  to_regclass('public.notifications') is not null
union all select 'provider_pair_unique_index',
  exists (select 1 from pg_indexes where schemaname='public'
          and indexname='message_conversations_provider_pair_uq');
