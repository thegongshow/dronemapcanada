-- Booking visibility + platform-admin invites (2026-12-15).
-- Run once in the Supabase SQL editor. The site also self-heals via
-- /api/my-bookings, so bookings are visible even before this runs;
-- this makes the underlying rows/policies correct permanently.

-- 1. Backfill provider_user_id from the linked provider profile, so
--    bookings/services created before the reviewer claimed their
--    profile route to them (Studio + RLS + payouts).
update public.bookings b
   set provider_user_id = pp.user_id
  from public.provider_profiles pp
 where b.provider_id = pp.id
   and b.provider_user_id is null
   and pp.user_id is not null;

update public.services s
   set provider_user_id = pp.user_id
  from public.provider_profiles pp
 where s.provider_id = pp.id
   and s.provider_user_id is null
   and pp.user_id is not null;

-- 2. Re-assert booking/payout read policies: candidate, booked
--    reviewer (by user id OR linked provider profile), provincial
--    admin for the booking's province, platform admin.
create or replace function public.is_platform_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles
                 where id = auth.uid() and role = 'platform_admin');
$$;

create or replace function public.my_province_admin_code()
returns text language sql stable security definer set search_path = public as $$
  select province_admin_code from public.profiles
  where id = auth.uid() and role in ('province_admin','platform_admin');
$$;

alter table public.bookings enable row level security;
drop policy if exists bookings_select on public.bookings;
create policy bookings_select on public.bookings for select using (
  candidate_id = auth.uid()
  or provider_user_id = auth.uid()
  or exists (select 1 from public.provider_profiles pp
             where pp.id = bookings.provider_id and pp.user_id = auth.uid())
  or province = public.my_province_admin_code()
  or exists (select 1 from public.provinces pv
             where pv.code = bookings.province
               and pv.admin_user_id = auth.uid())
  or public.is_platform_admin()
);

grant select on public.bookings to authenticated;
grant execute on function public.is_platform_admin() to anon, authenticated;
grant execute on function public.my_province_admin_code() to anon, authenticated;

-- 3. Role invites: platform-admin grants reserved for an email that
--    has no account yet. Service-role only (no client policies);
--    /api/invite writes, /api/claim-invite promotes on sign-in.
create table if not exists public.role_invites (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  role text not null check (role in ('platform_admin')),
  invited_by uuid references public.profiles (id) on delete set null,
  claimed_by uuid references public.profiles (id) on delete set null,
  claimed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists role_invites_email_idx
  on public.role_invites (lower(email), role) where claimed_at is null;
alter table public.role_invites enable row level security;
grant all on public.role_invites to service_role;

notify pgrst, 'reload schema';
