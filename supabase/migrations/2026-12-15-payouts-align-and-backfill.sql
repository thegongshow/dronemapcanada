-- Payout row missing after completion+confirm, admin stats zero.
-- Root causes: legacy payouts/provinces tables were never aligned (the
-- align migration covered provider_profiles/services/bookings only), so
-- the payout insert (or the provinces.admin_* lookup before it) could
-- fail after the booking flipped to 'completed'; retries then returned
-- "already completed" without recreating the row. Client payout select
-- also failed silently if created_at / RLS policy / grants were missing.
-- This aligns payouts + provinces, restores RLS/grants, and backfills a
-- pending 70/30 payout for every completed booking that lacks one.
-- Idempotent. Run in Supabase SQL editor, project rybrfcktxcvocigvdnui.

create extension if not exists pgcrypto;

create table if not exists public.payouts (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid, province text, gross_cents int,
  provider_cents int, admin_cents int,
  provider_user_id uuid, provider_name text,
  admin_user_id uuid, admin_name text,
  status text not null default 'pending',
  provider_transfer_id text, admin_transfer_id text,
  released_by uuid, paid_at timestamptz, notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Add every column the app reads/writes (legacy table may lack some).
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
alter table public.payouts alter column id set default gen_random_uuid();
alter table public.payouts alter column status set default 'pending';
alter table public.payouts alter column created_at set default now();
update public.payouts set status = 'pending' where status is null;
update public.payouts set created_at = now() where created_at is null;

-- Relax legacy NOT NULLs (except id) the app doesn't populate.
do $$
declare r record;
begin
  for r in
    select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'payouts'
      and is_nullable = 'NO' and column_name <> 'id'
  loop
    execute format('alter table public.payouts alter column %I drop not null',
                   r.column_name);
  end loop;
end $$;

-- Drop legacy FK/check constraints that can reject app inserts
-- (e.g. province -> provinces(code) when provinces is legacy-shaped,
-- provider_user_id -> profiles when provider not linked yet).
do $$
declare r record;
begin
  for r in
    select con.conname from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public' and rel.relname = 'payouts'
      and con.contype in ('f', 'c')
  loop
    execute format('alter table public.payouts drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.payouts
  add constraint payouts_status_check
  check (status in ('pending','paid','failed','held'));
create unique index if not exists payouts_booking_id_uidx
  on public.payouts (booking_id) where booking_id is not null;

-- Provinces: columns the completion/assign flows query.
alter table public.provinces add column if not exists code text;
alter table public.provinces add column if not exists name text;
alter table public.provinces add column if not exists admin_user_id uuid;
alter table public.provinces add column if not exists admin_name text;
alter table public.provinces add column if not exists admin_email text;
alter table public.provinces add column if not exists is_active boolean default true;
alter table public.provinces add column if not exists created_at timestamptz default now();

-- RLS + grants so platform/provider/province admins can actually read rows.
create or replace function public.is_platform_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles
                 where id = auth.uid() and role = 'platform_admin');
$$;
create or replace function public.my_province_admin_code()
returns text language sql stable security definer set search_path = public as $$
  select code from public.provinces where admin_user_id = auth.uid() limit 1;
$$;
alter table public.payouts enable row level security;
drop policy if exists payouts_select on public.payouts;
create policy payouts_select on public.payouts for select using (
  provider_user_id = auth.uid()
  or admin_user_id = auth.uid()
  or province = public.my_province_admin_code()
  or public.is_platform_admin()
);
grant select on public.payouts, public.provinces to authenticated;
grant select on public.provinces to anon;
grant all on public.payouts, public.provinces to service_role;
grant execute on function public.is_platform_admin() to anon, authenticated;
grant execute on function public.my_province_admin_code() to anon, authenticated;

-- Backfill EXISTING legacy rows (amount/amount_cents, status 'held',
-- no split/province columns) from their booking; held -> pending.
alter table public.payouts add column if not exists amount numeric;
alter table public.payouts add column if not exists amount_cents int;
alter table public.payouts add column if not exists provider_id uuid;
alter table public.payouts add column if not exists stripe_transfer_id text;
update public.payouts po set
  province=coalesce(po.province,b.province),
  gross_cents=coalesce(po.gross_cents,b.total_cents),
  admin_cents=coalesce(po.admin_cents,round(coalesce(b.subtotal_cents,b.total_cents)*0.3)::int),
  provider_cents=coalesce(po.provider_cents,b.total_cents-round(coalesce(b.subtotal_cents,b.total_cents)*0.3)::int),
  provider_user_id=coalesce(po.provider_user_id,b.provider_user_id),
  provider_name=coalesce(po.provider_name,b.provider_name),
  status=case when po.status is null or po.status='held' then 'pending' else po.status end
from public.bookings b where po.booking_id=b.id and b.total_cents is not null;
update public.payouts set amount_cents=provider_cents, amount=provider_cents/100.0
where provider_cents is not null;
update public.payouts set status='pending' where status='held';

-- Backfill: pending 70/30 for completed bookings with no payout row.
-- 30% of pre-tax subtotal to province; provider gets the rest incl. tax.
insert into public.payouts
  (booking_id, province, gross_cents, provider_cents, admin_cents,
   provider_user_id, provider_name, admin_user_id, admin_name, status)
select b.id, b.province, b.total_cents,
       b.total_cents - round(coalesce(b.subtotal_cents, b.total_cents) * 0.3)::int,
       round(coalesce(b.subtotal_cents, b.total_cents) * 0.3)::int,
       b.provider_user_id, b.provider_name,
       p.admin_user_id, coalesce(p.admin_name, 'Platform treasury'),
       'pending'
from public.bookings b
left join public.provinces p on p.code = b.province
where b.status = 'completed'
  and b.total_cents is not null
  and not exists (select 1 from public.payouts po where po.booking_id = b.id)
on conflict do nothing;

notify pgrst, 'reload schema';
