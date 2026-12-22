-- Stripe hardening (Build 2026-12-21a): webhook dedupe status/retry,
-- durable email outbox, booking slot exclusion, receipt snapshots.
-- Safe to re-run. Code degrades gracefully before this runs, except
-- slot exclusion and durable email retry need these objects.
begin;

-- 1) Webhook dedupe: processing/processed/failed lifecycle.
create table if not exists public.payment_events (
  id text primary key,
  event_type text,
  created_at timestamptz not null default now()
);
alter table public.payment_events add column if not exists event_type text;
alter table public.payment_events add column if not exists created_at timestamptz not null default now();
alter table public.payment_events add column if not exists status text not null default 'processed';
alter table public.payment_events add column if not exists attempts integer not null default 0;
alter table public.payment_events add column if not exists claimed_at timestamptz;
alter table public.payment_events add column if not exists processed_at timestamptz;
alter table public.payment_events add column if not exists last_error text;
alter table public.payment_events add column if not exists updated_at timestamptz not null default now();
create unique index if not exists payment_events_id_unique
  on public.payment_events (id);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from anon, authenticated;
grant all on public.payment_events to service_role;

-- 2) Durable transactional-email outbox (receipts/payout/dispute mail).
create table if not exists public.email_outbox (
  id text primary key,
  recipient text not null,
  subject text,
  payload jsonb not null,
  status text not null default 'pending'
    check (status in ('pending','sending','sent','failed')),
  attempts integer not null default 0,
  next_retry_at timestamptz not null default now(),
  last_error text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists email_outbox_retry_idx
  on public.email_outbox (status, next_retry_at);
alter table public.email_outbox enable row level security;
revoke all on public.email_outbox from anon, authenticated;
grant all on public.email_outbox to service_role;

-- 3) Receipt snapshot columns.
alter table public.bookings add column if not exists supplier_address text;
alter table public.bookings add column if not exists supplier_postal_code text;
alter table public.bookings add column if not exists payment_method_label text;
alter table public.provider_profiles add column if not exists legal_address text;
alter table public.provider_profiles add column if not exists postal_code text;

-- 4) Slot race: no overlapping pending/scheduled bookings per provider.
-- Generated local start/end (wall-clock; provider-local scheduling).
alter table public.bookings add column if not exists scheduled_start_local timestamp
  generated always as ((scheduled_date + scheduled_time)::timestamp) stored;
alter table public.bookings add column if not exists scheduled_end_local timestamp
  generated always as ((scheduled_date + scheduled_time)::timestamp
    + make_interval(mins => coalesce(duration_min, 60))) stored;
create extension if not exists btree_gist;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'bookings_no_overlap'
  ) then
    -- Only add when existing data is clean; otherwise leave a notice
    -- for manual cleanup instead of failing the whole migration.
    if exists (
      select 1 from public.bookings a join public.bookings b
        on a.provider_id = b.provider_id and a.id < b.id
       and a.status in ('pending_payment','pending','scheduled')
       and b.status in ('pending_payment','pending','scheduled')
       and tsrange(a.scheduled_start_local, a.scheduled_end_local)
           && tsrange(b.scheduled_start_local, b.scheduled_end_local)
    ) then
      raise notice 'bookings_no_overlap skipped: overlapping bookings exist; clean them and re-run';
    else
      alter table public.bookings add constraint bookings_no_overlap
        exclude using gist (
          provider_id with =,
          tsrange(scheduled_start_local, scheduled_end_local) with &&
        ) where (provider_id is not null
          and status in ('pending_payment','pending','scheduled'));
    end if;
  end if;
end $$;

notify pgrst, 'reload schema';
select 'payment_events_status' as check_name,
  exists (select 1 from information_schema.columns
    where table_schema='public' and table_name='payment_events'
      and column_name='status') as ok
union all select 'email_outbox_table',
  to_regclass('public.email_outbox') is not null
union all select 'email_outbox_no_client_select',
  not has_table_privilege('anon','public.email_outbox','select')
  and not has_table_privilege('authenticated','public.email_outbox','select')
union all select 'receipt_snapshot_columns',
  exists (select 1 from information_schema.columns
    where table_schema='public' and table_name='bookings'
      and column_name='payment_method_label')
union all select 'bookings_no_overlap_constraint',
  exists (select 1 from pg_constraint where conname='bookings_no_overlap');
commit;
