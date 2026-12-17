-- Drone Map Canada — Stage 3 schema (Supabase Postgres)
-- Run in Supabase SQL editor (or `supabase db push`). Idempotent-ish: safe to
-- re-run on a fresh project. Money = integer cents CAD.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  display_name text,
  phone text,
  role text not null default 'candidate'
    check (role in ('candidate','provider','province_admin','platform_admin')),
  province_admin_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Existing projects may already have a bare public.profiles table (e.g. from
-- a starter template) without email/role/etc. Add every column idempotently
-- BEFORE any function/policy below references them.
alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists display_name text;
alter table public.profiles add column if not exists phone text;
alter table public.profiles add column if not exists role text not null default 'candidate';
alter table public.profiles add column if not exists province_admin_code text;
alter table public.profiles add column if not exists created_at timestamptz not null default now();
alter table public.profiles add column if not exists updated_at timestamptz not null default now();
-- Backfill email from auth.users where missing, then enforce defaults.
update public.profiles p set email = u.email
  from auth.users u where u.id = p.id and (p.email is null or p.email = '');
update public.profiles set role = 'candidate' where role is null;
alter table public.profiles alter column role set default 'candidate';
do $$ begin
  if not exists (select 1 from pg_constraint
                 where conname = 'profiles_role_check'
                   and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles add constraint profiles_role_check
      check (role in ('candidate','provider','province_admin','platform_admin'));
  end if;
exception when others then null; -- pre-existing equivalent constraint
end $$;

-- Block self-escalation: only platform admins (or service role) may change
-- role / province_admin_code.
create or replace function public.guard_profile_role()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.role is distinct from old.role
      or new.province_admin_code is distinct from old.province_admin_code)
     and coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and not exists (select 1 from public.profiles p
                     where p.id = auth.uid() and p.role = 'platform_admin') then
    raise exception 'role changes require platform admin';
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists guard_profile_role on public.profiles;
create trigger guard_profile_role before update on public.profiles
  for each row execute function public.guard_profile_role();

-- Auto-create profile on signup.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, new.raw_user_meta_data ->> 'display_name')
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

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

-- --------------------------------------------------------------- provinces
create table if not exists public.provinces (
  code text primary key,
  name text not null,
  is_active boolean not null default true,
  sort_order int, -- provider-chosen display order in Studio
  admin_user_id uuid references public.profiles (id) on delete set null,
  admin_name text,
  admin_email text,
  created_at timestamptz not null default now()
);

insert into public.provinces (code, name) values
  ('BC','British Columbia'),('AB','Alberta'),('SK','Saskatchewan'),
  ('MB','Manitoba'),('ON','Ontario'),('QC','Quebec'),
  ('NB','New Brunswick'),('NS','Nova Scotia'),
  ('PE','Prince Edward Island'),('NL','Newfoundland and Labrador'),
  ('YT','Yukon'),('NT','Northwest Territories'),('NU','Nunavut')
on conflict (code) do nothing;

-- --------------------------------------------------------- provider profiles
create table if not exists public.provider_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  invited_email text,
  display_name text not null,
  avatar_url text,
  bio text,
  credentials text[] not null default '{}',
  languages text[] not null default '{}',
  pilot_certificate text check (pilot_certificate in ('advanced_ops','level_1_complex')),
  roc_a_examiner boolean not null default false,
  province text not null references public.provinces (code),
  city text not null,
  service_area text,
  service_areas jsonb not null default '[]'::jsonb, -- [{city,province,lat,lng}] extra map pins
  lat double precision,
  lng double precision,
  years_experience int,
  availability jsonb not null default '[]'::jsonb, -- [{day:0-6,start:"09:00",end:"17:00"}]
  legal_name text, -- supplier legal/company name shown on customer invoices
  tax_number text,
  charge_taxes boolean not null default false,
  tax_rates jsonb not null default '[]'::jsonb, -- [{"label":"GST","rate":5}]
  verified boolean not null default false,
  suspended boolean not null default false,
  is_demo boolean not null default false,
  rating numeric(2,1) not null default 0,
  review_count int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id)
);

-- Stripe account ids live apart from the public profile row.
create table if not exists public.provider_payout_accounts (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  stripe_account_id text,
  stripe_onboarding_complete boolean not null default false,
  updated_at timestamptz not null default now()
);

-- Reviewer onboarding intent (service-role only): lets admins see
-- incomplete providers before a profile exists / Stripe is linked.
create table if not exists public.provider_onboarding (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  province text references public.provinces (code),
  source text,
  started_at timestamptz not null default now(),
  profile_created_at timestamptz,
  alerted_at timestamptz,
  created_alerted_at timestamptz
);
alter table public.provider_onboarding enable row level security;
revoke all on public.provider_onboarding from anon, authenticated;
grant all on public.provider_onboarding to service_role;

-- ---------------------------------------------------------------- services
create table if not exists public.services (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references public.provider_profiles (id) on delete cascade,
  provider_user_id uuid references public.profiles (id) on delete set null,
  provider_name text,
  title text not null,
  description text,
  includes text[] not null default '{}',
  service_type text not null
    check (service_type in ('prep_session','flight_review','roc_a_exam','training')),
  offering_key text, -- preset key, e.g. 'advanced_flight_review'
  price_cents int not null check (price_cents >= 0),
  price_unit text not null default 'flat' check (price_unit in ('flat','hour')),
  duration_min int not null default 60 check (duration_min > 0),
  province text not null references public.provinces (code),
  city text not null,
  lat double precision,
  lng double precision,
  image_url text,
  tags text[] not null default '{}',
  is_active boolean not null default true,
  sort_order int, -- provider-chosen display order in Studio
  rating numeric(2,1) not null default 0,
  review_count int not null default 0,
  bookings_count int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists services_province_idx on public.services (province) where is_active;
create index if not exists services_provider_idx on public.services (provider_id);

-- ---------------------------------------------------------------- bookings
create table if not exists public.bookings (
  id uuid primary key default gen_random_uuid(),
  candidate_id uuid references public.profiles (id) on delete set null,
  service_id uuid not null references public.services (id) on delete restrict,
  provider_id uuid not null references public.provider_profiles (id) on delete restrict,
  provider_user_id uuid references public.profiles (id) on delete set null,
  service_title text,
  provider_name text,
  province text not null references public.provinces (code),
  city text,
  scheduled_date date not null,
  scheduled_time time not null,
  duration_min int not null,
  subtotal_cents int not null check (subtotal_cents >= 0),
  tax_cents int not null default 0 check (tax_cents >= 0),
  tax_breakdown jsonb not null default '[]'::jsonb, -- [{"label":"GST","rate":5,"cents":1250}]
  supplier_name text, -- snapshot: provider/school legal name at booking time
  supplier_tax_number text, -- snapshot; only when tax charged
  supplier_city text,
  supplier_province text,
  platform_fee_cents int not null default 0 check (platform_fee_cents >= 0), -- legacy customer fee; 0 = no customer fee
  total_cents int not null check (total_cents >= 0), -- subtotal + tax (+ legacy platform fee)
  status text not null default 'pending_payment'
    check (status in ('pending_payment','scheduled','completed','disputed','cancelled')),
  notes text,
  candidate_name text,
  candidate_email text,
  aircraft text,
  stripe_checkout_session_id text,
  stripe_payment_intent_id text,
  paid_at timestamptz,
  completed_at timestamptz,
  tc_reference_number text,
  completion_date date,
  completion_start_time time,
  completion_end_time time,
  completion_result text check (completion_result in ('pass','fail')),
  completion_notes text,
  completion_submitted_at timestamptz,
  completion_submitted_by uuid,
  candidate_pilot_certificate_number text,
  candidate_tc_account_number text,
  candidate_confirmed boolean not null default false,
  dispute_reason text,
  dispute_window_ends timestamptz,
  payout_released boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists bookings_candidate_idx on public.bookings (candidate_id);
create index if not exists bookings_provider_idx on public.bookings (provider_user_id);
create index if not exists bookings_slot_idx
  on public.bookings (provider_id, scheduled_date, scheduled_time)
  where status in ('pending_payment','scheduled');

-- ----------------------------------------------------------------- payouts
create table if not exists public.payouts (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references public.bookings (id) on delete restrict,
  province text not null references public.provinces (code),
  gross_cents int not null, -- split base: subtotal + tax
  provider_cents int not null, -- 70%
  admin_cents int not null,    -- 25% (30% legacy customer-fee bookings)
  platform_cents int not null default 0, -- 5% retained, covers Stripe fees
  provider_user_id uuid references public.profiles (id) on delete set null,
  provider_name text,
  admin_user_id uuid references public.profiles (id) on delete set null,
  admin_name text,
  status text not null default 'pending'
    check (status in ('pending','paid','failed','held')),
  provider_transfer_id text,
  admin_transfer_id text,
  released_by uuid references public.profiles (id) on delete set null,
  paid_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (provider_cents + admin_cents + platform_cents >= gross_cents)
);

-- ----------------------------------------------------------------- reviews
create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references public.bookings (id) on delete cascade,
  service_id uuid references public.services (id) on delete set null,
  provider_id uuid references public.provider_profiles (id) on delete set null,
  provider_user_id uuid references public.profiles (id) on delete set null,
  candidate_id uuid references public.profiles (id) on delete set null,
  candidate_name text,
  rating int not null check (rating between 1 and 5),
  comment text,
  provider_reply text,
  province text,
  -- Review moderation: new reviews are screened in the back end.
  -- Only 'approved' reviews are public / count toward ratings.
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected')),
  moderated_by uuid references public.profiles (id) on delete set null,
  moderated_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists reviews_status_idx on public.reviews (status);
create index if not exists reviews_province_idx on public.reviews (province);

-- Maintain rating aggregates on provider_profiles + services.
create or replace function public.refresh_rating_aggregates()
returns trigger language plpgsql security definer set search_path = public as $$
declare pid uuid := coalesce(new.provider_id, old.provider_id);
        sid uuid := coalesce(new.service_id, old.service_id);
begin
  if pid is not null then
    update public.provider_profiles set
      rating = coalesce((select round(avg(rating)::numeric,1) from public.reviews where provider_id = pid and status = 'approved'),0),
      review_count = (select count(*) from public.reviews where provider_id = pid and status = 'approved')
    where id = pid;
  end if;
  if sid is not null then
    update public.services set
      rating = coalesce((select round(avg(rating)::numeric,1) from public.reviews where service_id = sid and status = 'approved'),0),
      review_count = (select count(*) from public.reviews where service_id = sid and status = 'approved')
    where id = sid;
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists reviews_aggregate on public.reviews;
create trigger reviews_aggregate after insert or update or delete on public.reviews
  for each row execute function public.refresh_rating_aggregates();


-- Idempotency: add any missing columns on pre-existing tables before RLS.
alter table public.provinces add column if not exists name text;
alter table public.provinces add column if not exists is_active boolean not null default true;
alter table public.provinces add column if not exists admin_user_id uuid;
alter table public.provinces add column if not exists admin_name text;
alter table public.provinces add column if not exists admin_email text;
alter table public.provinces add column if not exists created_at timestamptz not null default now();
alter table public.provider_profiles add column if not exists user_id uuid;
alter table public.provider_profiles add column if not exists invited_email text;
alter table public.provider_profiles add column if not exists display_name text;
alter table public.provider_profiles add column if not exists avatar_url text;
alter table public.provider_profiles add column if not exists bio text;
alter table public.provider_profiles add column if not exists credentials text[] not null default '{}';
alter table public.provider_profiles add column if not exists languages text[] not null default '{}';
alter table public.provider_profiles add column if not exists pilot_certificate text;
alter table public.provider_profiles add column if not exists roc_a_examiner boolean not null default false;
alter table public.provider_profiles add column if not exists province text;
alter table public.provider_profiles add column if not exists city text;
alter table public.provider_profiles add column if not exists service_area text;
alter table public.provider_profiles add column if not exists service_areas jsonb not null default '[]'::jsonb;
alter table public.provider_profiles add column if not exists lat double precision;
alter table public.provider_profiles add column if not exists lng double precision;
alter table public.provider_profiles add column if not exists years_experience int;
alter table public.provider_profiles add column if not exists availability jsonb not null default '[]'::jsonb;
alter table public.provider_profiles add column if not exists legal_name text;
alter table public.provider_profiles add column if not exists tax_number text;
alter table public.provider_profiles add column if not exists charge_taxes boolean not null default false;
alter table public.provider_profiles add column if not exists tax_rates jsonb not null default '[]'::jsonb;
alter table public.provider_profiles add column if not exists verified boolean not null default false;
alter table public.provider_profiles add column if not exists suspended boolean not null default false;
alter table public.provider_profiles add column if not exists is_demo boolean not null default false;
alter table public.provider_profiles add column if not exists rating numeric(2,1) not null default 0;
alter table public.provider_profiles add column if not exists review_count int not null default 0;
alter table public.provider_profiles add column if not exists created_at timestamptz not null default now();
alter table public.provider_profiles add column if not exists updated_at timestamptz not null default now();
alter table public.provinces add column if not exists legal_name text;
alter table public.provinces add column if not exists tax_number text;
alter table public.bookings add column if not exists supplier_name text;
alter table public.bookings add column if not exists supplier_tax_number text;
alter table public.bookings add column if not exists supplier_city text;
alter table public.bookings add column if not exists supplier_province text;
alter table public.provider_payout_accounts add column if not exists stripe_account_id text;
alter table public.provider_payout_accounts add column if not exists stripe_onboarding_complete boolean not null default false;
alter table public.provider_payout_accounts add column if not exists updated_at timestamptz not null default now();
alter table public.services add column if not exists provider_id uuid;
alter table public.services add column if not exists provider_user_id uuid;
alter table public.services add column if not exists provider_name text;
alter table public.services add column if not exists title text;
alter table public.services add column if not exists description text;
alter table public.services add column if not exists includes text[] not null default '{}';
alter table public.services add column if not exists service_type text;
alter table public.services add column if not exists offering_key text;
alter table public.services add column if not exists price_cents int;
alter table public.services add column if not exists price_unit text not null default 'flat';
alter table public.services add column if not exists duration_min int not null default 60;
alter table public.services add column if not exists province text;
alter table public.services add column if not exists city text;
alter table public.services add column if not exists lat double precision;
alter table public.services add column if not exists lng double precision;
alter table public.services add column if not exists image_url text;
alter table public.services add column if not exists tags text[] not null default '{}';
alter table public.services add column if not exists is_active boolean not null default true;
alter table public.services add column if not exists rating numeric(2,1) not null default 0;
alter table public.services add column if not exists review_count int not null default 0;
alter table public.services add column if not exists bookings_count int not null default 0;
alter table public.services add column if not exists created_at timestamptz not null default now();
alter table public.services add column if not exists updated_at timestamptz not null default now();
alter table public.bookings add column if not exists candidate_id uuid;
alter table public.bookings add column if not exists service_id uuid;
alter table public.bookings add column if not exists provider_id uuid;
alter table public.bookings add column if not exists provider_user_id uuid;
alter table public.bookings add column if not exists service_title text;
alter table public.bookings add column if not exists provider_name text;
alter table public.bookings add column if not exists province text;
alter table public.bookings add column if not exists city text;
alter table public.bookings add column if not exists scheduled_date date;
alter table public.bookings add column if not exists scheduled_time time;
alter table public.bookings add column if not exists duration_min int;
alter table public.bookings add column if not exists subtotal_cents int;
alter table public.bookings add column if not exists tax_cents int not null default 0;
alter table public.bookings add column if not exists tax_breakdown jsonb not null default '[]'::jsonb;
alter table public.bookings add column if not exists total_cents int;
alter table public.bookings add column if not exists status text not null default 'pending_payment';
alter table public.bookings add column if not exists notes text;
alter table public.bookings add column if not exists candidate_name text;
alter table public.bookings add column if not exists candidate_email text;
alter table public.bookings add column if not exists aircraft text;
alter table public.bookings add column if not exists stripe_checkout_session_id text;
alter table public.bookings add column if not exists stripe_payment_intent_id text;
alter table public.bookings add column if not exists paid_at timestamptz;
alter table public.bookings add column if not exists completed_at timestamptz;
alter table public.bookings add column if not exists tc_reference_number text;
alter table public.bookings add column if not exists candidate_confirmed boolean not null default false;
alter table public.bookings add column if not exists dispute_reason text;
alter table public.bookings add column if not exists dispute_window_ends timestamptz;
alter table public.bookings add column if not exists payout_released boolean not null default false;
alter table public.bookings add column if not exists created_at timestamptz not null default now();
alter table public.bookings add column if not exists updated_at timestamptz not null default now();
alter table public.payouts add column if not exists booking_id uuid;
alter table public.payouts add column if not exists province text;
alter table public.payouts add column if not exists gross_cents int;
alter table public.payouts add column if not exists provider_cents int;
alter table public.payouts add column if not exists admin_cents int;
alter table public.payouts add column if not exists provider_user_id uuid;
alter table public.payouts add column if not exists provider_name text;
alter table public.payouts add column if not exists admin_user_id uuid;
alter table public.payouts add column if not exists admin_name text;
alter table public.payouts add column if not exists status text not null default 'pending';
alter table public.payouts add column if not exists provider_transfer_id text;
alter table public.payouts add column if not exists admin_transfer_id text;
alter table public.payouts add column if not exists released_by uuid;
alter table public.payouts add column if not exists paid_at timestamptz;
alter table public.payouts add column if not exists notes text;
alter table public.payouts add column if not exists created_at timestamptz not null default now();
alter table public.payouts add column if not exists updated_at timestamptz not null default now();
alter table public.reviews add column if not exists booking_id uuid;
alter table public.reviews add column if not exists service_id uuid;
alter table public.reviews add column if not exists provider_id uuid;
alter table public.reviews add column if not exists provider_user_id uuid;
alter table public.reviews add column if not exists candidate_id uuid;
alter table public.reviews add column if not exists candidate_name text;
alter table public.reviews add column if not exists rating int;
alter table public.reviews add column if not exists comment text;
alter table public.reviews add column if not exists provider_reply text;
alter table public.reviews add column if not exists province text;
alter table public.reviews add column if not exists status text not null default 'pending';
alter table public.reviews add column if not exists moderated_by uuid;
alter table public.reviews add column if not exists moderated_at timestamptz;
alter table public.reviews add column if not exists created_at timestamptz not null default now();

-- --------------------------------------------------------------------- RLS
alter table public.profiles enable row level security;
alter table public.provinces enable row level security;
alter table public.provider_profiles enable row level security;
alter table public.provider_payout_accounts enable row level security;
alter table public.services enable row level security;
alter table public.bookings enable row level security;
alter table public.payouts enable row level security;
alter table public.reviews enable row level security;

-- profiles: read own (or platform admin); update own (role guarded above).
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select
  using (id = auth.uid() or public.is_platform_admin());
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update
  using (id = auth.uid() or public.is_platform_admin())
  with check (id = auth.uid() or public.is_platform_admin());

-- provinces: public read; platform admin writes.
drop policy if exists provinces_select on public.provinces;
create policy provinces_select on public.provinces for select using (true);
drop policy if exists provinces_write on public.provinces;
create policy provinces_write on public.provinces for all
  using (public.is_platform_admin()) with check (public.is_platform_admin());

-- provider_profiles: public read (not suspended, or owner/admin);
-- create as self; update/delete owner or platform admin.
drop policy if exists providers_select on public.provider_profiles;
create policy providers_select on public.provider_profiles for select
  using (not suspended or user_id = auth.uid() or public.is_platform_admin());
drop policy if exists providers_insert on public.provider_profiles;
create policy providers_insert on public.provider_profiles for insert
  with check (user_id = auth.uid() or public.is_platform_admin());
drop policy if exists providers_update on public.provider_profiles;
create policy providers_update on public.provider_profiles for update
  using (user_id = auth.uid() or public.is_platform_admin())
  with check (user_id = auth.uid() or public.is_platform_admin());
drop policy if exists providers_delete on public.provider_profiles;
create policy providers_delete on public.provider_profiles for delete
  using (user_id = auth.uid() or public.is_platform_admin());

-- payout accounts: owner or platform admin only; writes via service role.
drop policy if exists payout_accounts_select on public.provider_payout_accounts;
create policy payout_accounts_select on public.provider_payout_accounts for select
  using (user_id = auth.uid() or public.is_platform_admin());

-- services: public read active; owner/admin write.
drop policy if exists services_select on public.services;
create policy services_select on public.services for select
  using (is_active or provider_user_id = auth.uid() or public.is_platform_admin());
drop policy if exists services_insert on public.services;
create policy services_insert on public.services for insert
  with check (provider_user_id = auth.uid() or public.is_platform_admin());
drop policy if exists services_update on public.services;
create policy services_update on public.services for update
  using (provider_user_id = auth.uid() or public.is_platform_admin())
  with check (provider_user_id = auth.uid() or public.is_platform_admin());
drop policy if exists services_delete on public.services;
create policy services_delete on public.services for delete
  using (provider_user_id = auth.uid() or public.is_platform_admin());

-- bookings: read candidate / booked provider / province admin / platform
-- admin. No direct client writes — serverless functions (service role) own
-- every transition, including creation via create-checkout.
drop policy if exists bookings_select on public.bookings;
create policy bookings_select on public.bookings for select using (
  candidate_id = auth.uid()
  or provider_user_id = auth.uid()
  or province = public.my_province_admin_code()
  or public.is_platform_admin()
);

-- payouts: read provider / province admin / platform admin; service-role writes.
drop policy if exists payouts_select on public.payouts;
create policy payouts_select on public.payouts for select using (
  provider_user_id = auth.uid()
  or admin_user_id = auth.uid()
  or province = public.my_province_admin_code()
  or public.is_platform_admin()
);

-- reviews: approved are public; candidate sees own; province admin sees
-- their province; platform admin sees/moderates all. Candidates insert
-- only pending reviews for their own completed booking; only the platform
-- admin may update (moderate), so providers cannot approve their own.
drop policy if exists reviews_select on public.reviews;
create policy reviews_select on public.reviews for select using (
  status = 'approved'
  or candidate_id = auth.uid()
  or province = public.my_province_admin_code()
  or public.is_platform_admin()
);
drop policy if exists reviews_insert on public.reviews;
create policy reviews_insert on public.reviews for insert with check (
  candidate_id = auth.uid()
  and status = 'pending'
  and moderated_by is null
  and moderated_at is null
  and exists (select 1 from public.bookings b
              where b.id = booking_id and b.candidate_id = auth.uid()
                and b.status = 'completed')
);
drop policy if exists reviews_update on public.reviews;
create policy reviews_update on public.reviews for update
  using (public.is_platform_admin())
  with check (public.is_platform_admin());
drop policy if exists reviews_delete on public.reviews;
create policy reviews_delete on public.reviews for delete
  using (candidate_id = auth.uid() or public.is_platform_admin());
-- Fix: RLS policies existed but no table GRANTs, so PostgREST returned
-- 42501 "permission denied" for anon/authenticated on every table.
-- Symptom: profile fetch failed silently, role defaulted to candidate,
-- platform_admin was never recognized in the app.
-- RLS still restricts rows; these grants only allow the API roles to
-- attempt the operations the policies describe.

grant select on public.provinces, public.provider_profiles,
  public.services, public.reviews to anon;

grant select on public.profiles, public.provinces,
  public.provider_profiles, public.provider_payout_accounts,
  public.services, public.bookings, public.payouts,
  public.reviews to authenticated;

grant update on public.profiles to authenticated;
grant insert, update, delete on public.provinces to authenticated;
grant insert, update, delete on public.provider_profiles to authenticated;
grant insert, update, delete on public.services to authenticated;
grant insert, update, delete on public.reviews to authenticated;
-- bookings/payouts: no direct client writes (service role only).

grant all on all tables in schema public to service_role;
grant execute on function public.is_platform_admin() to anon, authenticated;
grant execute on function public.my_province_admin_code() to anon, authenticated;

notify pgrst, 'reload schema';

-- Provider completion details (see migrations/2026-12-15-completion-details.sql)
alter table public.bookings add column if not exists completion_date date;
alter table public.bookings add column if not exists completion_start_time time;
alter table public.bookings add column if not exists completion_end_time time;
alter table public.bookings add column if not exists completion_result text;
alter table public.bookings add column if not exists completion_notes text;
alter table public.bookings add column if not exists completion_submitted_at timestamptz;
alter table public.bookings add column if not exists completion_submitted_by uuid;
alter table public.bookings add column if not exists candidate_pilot_certificate_number text;
alter table public.bookings add column if not exists candidate_tc_account_number text;
-- Admin activity audit log (2026-12-16)
-- Who (platform / provincial admin) did what, when. Service-role
-- only; the site degrades gracefully before this runs (actions
-- still work, logging is a silent no-op).
-- Run once in Supabase SQL Editor. Expect 3 rows, all ok=true.

create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  actor_user_id uuid,
  actor_email text,
  actor_role text,
  province text,
  action text not null,
  target text,
  details text
);
create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);
alter table public.admin_audit_log enable row level security;
revoke all on public.admin_audit_log from anon, authenticated;
grant all on public.admin_audit_log to service_role;

comment on table public.admin_audit_log is
  'Platform/provincial admin activity: who did what (service-role only)';

