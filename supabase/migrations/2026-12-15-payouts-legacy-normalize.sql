-- Legacy payout row showed NaN / undefined province, status 'held'
-- with no Release button. Live legacy payouts columns are:
-- id, booking_id, amount, amount_cents, provider_user_id, provider_id,
-- status, paid_at, released_at, created_at, updated_at,
-- stripe_transfer_id, currency, failure_reason
-- (no province/gross_cents/provider_cents/admin_cents/...).
-- This adds the app columns, backfills EXISTING rows from their booking
-- (70/30 of pre-tax subtotal, tax to provider in full), flips
-- 'held' -> 'pending' (releasable), syncs legacy amount fields to the
-- provider share, and inserts any missing payout. Idempotent.
-- Run in Supabase SQL editor, project rybrfcktxcvocigvdnui.
-- Safe to run instead of / after 2026-12-15-payouts-align-and-backfill.

create extension if not exists pgcrypto;
create table if not exists public.payouts (id uuid primary key default gen_random_uuid());

alter table public.payouts add column if not exists booking_id uuid;
alter table public.payouts add column if not exists province text;
alter table public.payouts add column if not exists gross_cents int;
alter table public.payouts add column if not exists provider_cents int;
alter table public.payouts add column if not exists admin_cents int;
alter table public.payouts add column if not exists provider_user_id uuid;
alter table public.payouts add column if not exists provider_name text;
alter table public.payouts add column if not exists admin_user_id uuid;
alter table public.payouts add column if not exists admin_name text;
alter table public.payouts add column if not exists status text default 'pending';
alter table public.payouts add column if not exists provider_transfer_id text;
alter table public.payouts add column if not exists admin_transfer_id text;
alter table public.payouts add column if not exists released_by uuid;
alter table public.payouts add column if not exists paid_at timestamptz;
alter table public.payouts add column if not exists notes text;
alter table public.payouts add column if not exists created_at timestamptz default now();
alter table public.payouts add column if not exists updated_at timestamptz default now();
-- Legacy columns (kept in sync for any old readers).
alter table public.payouts add column if not exists amount numeric;
alter table public.payouts add column if not exists amount_cents int;
alter table public.payouts add column if not exists provider_id uuid;
alter table public.payouts add column if not exists stripe_transfer_id text;
alter table public.payouts add column if not exists released_at timestamptz;
alter table public.payouts add column if not exists currency text default 'cad';

alter table public.provinces add column if not exists code text;
alter table public.provinces add column if not exists name text;
alter table public.provinces add column if not exists admin_user_id uuid;
alter table public.provinces add column if not exists admin_name text;
alter table public.provinces add column if not exists admin_email text;

-- Relax legacy NOT NULLs (except id) and drop legacy FK/checks.
do $$
declare r record;
begin
  for r in select column_name from information_schema.columns
    where table_schema='public' and table_name='payouts'
      and is_nullable='NO' and column_name<>'id'
  loop execute format('alter table public.payouts alter column %I drop not null', r.column_name); end loop;
  for r in select con.conname from pg_constraint con
    join pg_class rel on rel.oid=con.conrelid
    join pg_namespace nsp on nsp.oid=rel.relnamespace
    where nsp.nspname='public' and rel.relname='payouts' and con.contype in ('f','c')
  loop execute format('alter table public.payouts drop constraint %I', r.conname); end loop;
end $$;
alter table public.payouts add constraint payouts_status_check
  check (status in ('pending','paid','failed','held'));
create unique index if not exists payouts_booking_id_uidx
  on public.payouts (booking_id) where booking_id is not null;

-- Backfill EXISTING rows from their booking.
update public.payouts po set
  province = coalesce(po.province, b.province),
  gross_cents = coalesce(po.gross_cents, b.total_cents),
  admin_cents = coalesce(po.admin_cents,
    round(coalesce(b.subtotal_cents, b.total_cents) * 0.3)::int),
  provider_cents = coalesce(po.provider_cents,
    b.total_cents - round(coalesce(b.subtotal_cents, b.total_cents) * 0.3)::int),
  provider_user_id = coalesce(po.provider_user_id, b.provider_user_id, pp.user_id),
  provider_id = coalesce(po.provider_id, b.provider_id),
  provider_name = coalesce(po.provider_name, b.provider_name),
  admin_user_id = coalesce(po.admin_user_id, pv.admin_user_id),
  admin_name = coalesce(po.admin_name, pv.admin_name, 'Platform treasury'),
  provider_transfer_id = coalesce(po.provider_transfer_id, po.stripe_transfer_id),
  paid_at = coalesce(po.paid_at, po.released_at),
  status = case when po.status is null or po.status='held' then 'pending' else po.status end,
  updated_at = now()
from public.bookings b
left join public.provinces pv on pv.code = b.province
left join public.provider_profiles pp on pp.id = b.provider_id
where po.booking_id = b.id and b.total_cents is not null;

-- Sync legacy amount fields to provider share (dollars + cents).
update public.payouts set
  amount_cents = provider_cents,
  amount = provider_cents / 100.0,
  currency = coalesce(currency, 'cad')
where provider_cents is not null;

-- Any held row without a booking still becomes releasable-pending.
update public.payouts set status='pending' where status='held' or status is null;

-- Insert missing payouts for completed bookings.
insert into public.payouts
  (booking_id, province, gross_cents, provider_cents, admin_cents,
   amount, amount_cents, provider_id, provider_user_id, provider_name,
   admin_user_id, admin_name, status, currency)
select b.id, b.province, b.total_cents,
  b.total_cents - round(coalesce(b.subtotal_cents,b.total_cents)*0.3)::int,
  round(coalesce(b.subtotal_cents,b.total_cents)*0.3)::int,
  (b.total_cents - round(coalesce(b.subtotal_cents,b.total_cents)*0.3)::int)/100.0,
  b.total_cents - round(coalesce(b.subtotal_cents,b.total_cents)*0.3)::int,
  b.provider_id, coalesce(b.provider_user_id, pp.user_id), b.provider_name,
  pv.admin_user_id, coalesce(pv.admin_name,'Platform treasury'), 'pending', 'cad'
from public.bookings b
left join public.provinces pv on pv.code=b.province
left join public.provider_profiles pp on pp.id=b.provider_id
where b.status='completed' and b.total_cents is not null
  and not exists (select 1 from public.payouts po where po.booking_id=b.id)
on conflict do nothing;

-- RLS + grants.
create or replace function public.is_platform_admin()
returns boolean language sql stable security definer set search_path=public as $$
  select exists (select 1 from public.profiles where id=auth.uid() and role='platform_admin'); $$;
create or replace function public.my_province_admin_code()
returns text language sql stable security definer set search_path=public as $$
  select code from public.provinces where admin_user_id=auth.uid() limit 1; $$;
alter table public.payouts enable row level security;
drop policy if exists payouts_select on public.payouts;
create policy payouts_select on public.payouts for select using (
  provider_user_id=auth.uid() or admin_user_id=auth.uid()
  or province=public.my_province_admin_code() or public.is_platform_admin());
grant select on public.payouts, public.provinces to authenticated;
grant select on public.provinces to anon;
grant all on public.payouts, public.provinces to service_role;
grant execute on function public.is_platform_admin() to anon, authenticated;
grant execute on function public.my_province_admin_code() to anon, authenticated;

notify pgrst, 'reload schema';
