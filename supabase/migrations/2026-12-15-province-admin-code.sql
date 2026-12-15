-- Fix: "Could not find the 'province_admin_code' column of 'profiles' in
-- the schema cache" when assigning a provincial admin (e.g. BC).
-- The live profiles/provinces tables predate these columns. Idempotent:
-- safe to re-run. Run in Supabase SQL editor, project rybrfcktxcvocigvdnui.

alter table public.profiles
  add column if not exists province_admin_code text;
alter table public.profiles
  add column if not exists email text;
alter table public.profiles
  add column if not exists display_name text;
alter table public.profiles
  add column if not exists role text not null default 'candidate';
alter table public.profiles
  add column if not exists updated_at timestamptz not null default now();

-- provinces admin columns the app writes on assign/clear (also used by
-- complete-booking / release-payout to find the 30% recipient).
alter table public.provinces
  add column if not exists admin_user_id uuid;
alter table public.provinces
  add column if not exists admin_name text;
alter table public.provinces
  add column if not exists admin_email text;

-- Helpers the RLS policies call; recreate now the column exists.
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

grant execute on function public.is_platform_admin() to anon, authenticated;
grant execute on function public.my_province_admin_code() to anon, authenticated;

-- Backfill each side from the other where only one was recorded.
update public.provinces pv
   set admin_user_id = p.id,
       admin_name = coalesce(pv.admin_name, p.display_name),
       admin_email = coalesce(pv.admin_email, p.email)
  from public.profiles p
 where p.province_admin_code = pv.code
   and p.role in ('province_admin','platform_admin')
   and pv.admin_user_id is null;

update public.profiles p
   set province_admin_code = pv.code
  from public.provinces pv
 where pv.admin_user_id = p.id
   and p.province_admin_code is null;

-- Temporary BC admin: Robin (platform admin) until bc@dronemapcanada.ca
-- exists. Keeps role = 'platform_admin' — assigning a province must not
-- demote the platform admin. Remove/reassign later from Platform > Provinces.
update public.profiles
   set province_admin_code = 'BC'
 where lower(email) = 'therealrobinbloch@gmail.com';

update public.provinces pv
   set admin_user_id = p.id,
       admin_name = coalesce(p.display_name, 'Robin Bloch'),
       admin_email = p.email
  from public.profiles p
 where pv.code = 'BC'
   and lower(p.email) = 'therealrobinbloch@gmail.com';

-- Refresh PostgREST so the new columns leave the "schema cache" error.
notify pgrst, 'reload schema';

-- Verify: expect Robin, platform_admin, BC; and BC row with his email.
select email, role, province_admin_code from public.profiles
 where lower(email) = 'therealrobinbloch@gmail.com';
select code, admin_name, admin_email from public.provinces where code = 'BC';
