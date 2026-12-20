-- Hire a Pilot marketplace MVP (2026-12-20)
-- Pilot profiles are separate from reviewer provider_profiles: an
-- account may hold either or both. Request-quote inquiries only;
-- no payments are taken for pilot work in this phase.
-- Run once in Supabase SQL editor. Expected: 7 rows, ok = true. Safe to rerun (az grant fix).

create table if not exists public.pilot_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  slug text not null unique,
  display_name text not null,
  business_name text,
  city text not null,
  province text not null,
  lat double precision,
  lng double precision,
  bio text,
  photo_url text,
  credentials text,
  insurance_status text,
  experience_years integer,
  aircraft text,
  languages jsonb not null default '["English"]'::jsonb,
  availability_note text,
  service_areas jsonb not null default '[]'::jsonb,
  verified boolean not null default false,
  suspended boolean not null default false,
  accept_inquiries boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.pilot_services (
  id uuid primary key default gen_random_uuid(),
  pilot_id uuid not null references public.pilot_profiles(id) on delete cascade,
  category_key text not null,
  title text not null,
  description text,
  price_cents integer,
  price_unit text not null default 'quote'
    check (price_unit in ('flat','hour','quote')),
  is_active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.pilot_inquiries (
  id uuid primary key default gen_random_uuid(),
  pilot_id uuid not null references public.pilot_profiles(id) on delete cascade,
  requester_user_id uuid references auth.users(id) on delete set null,
  requester_name text not null,
  requester_email text not null,
  requester_phone text,
  service_title text,
  category_key text,
  location text,
  preferred_date date,
  budget text,
  message text not null,
  status text not null default 'new'
    check (status in ('new','contacted','closed')),
  created_at timestamptz not null default now()
);

create index if not exists pilot_profiles_province_idx
  on public.pilot_profiles (province, verified, suspended);
create index if not exists pilot_services_pilot_idx
  on public.pilot_services (pilot_id, is_active, sort_order);
create index if not exists pilot_services_category_idx
  on public.pilot_services (category_key, is_active);
create index if not exists pilot_inquiries_pilot_idx
  on public.pilot_inquiries (pilot_id, created_at desc);
create index if not exists pilot_inquiries_email_idx
  on public.pilot_inquiries (lower(requester_email), created_at desc);

-- Pilot is its own account type, distinct from customer (candidate)
-- and flight reviewer (provider). Existing hats are never removed:
-- the API only sets role='pilot' when the account is a candidate.
do $$
declare c text;
begin
  select conname into c from pg_constraint
   where conrelid = 'public.profiles'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) ilike '%candidate%provider%';
  if c is not null then
    execute format('alter table public.profiles drop constraint %I', c);
  end if;
  alter table public.profiles add constraint profiles_role_check
    check (role in ('candidate','provider','pilot','province_admin','platform_admin'));
exception when duplicate_object then null;
end $$;

-- Server-only tables: RLS on, no anon/authenticated grants. All reads
-- and writes go through /api/claim-provider pilot_* actions using the
-- service role, which returns explicit public columns only (never
-- requester contact details or account emails to the public).
alter table public.pilot_profiles enable row level security;
alter table public.pilot_services enable row level security;
alter table public.pilot_inquiries enable row level security;
revoke all on public.pilot_profiles from anon, authenticated;
revoke all on public.pilot_services from anon, authenticated;
revoke all on public.pilot_inquiries from anon, authenticated;
grant all on public.pilot_profiles, public.pilot_services, public.pilot_inquiries to service_role;
notify pgrst, 'reload schema';

select 'pilot_profiles_table' as check_name,
  to_regclass('public.pilot_profiles') is not null as ok
union all select 'pilot_services_table',
  to_regclass('public.pilot_services') is not null
union all select 'pilot_inquiries_table',
  to_regclass('public.pilot_inquiries') is not null
union all select 'pilot_role_allowed',
  exists (select 1 from pg_constraint
    where conrelid = 'public.profiles'::regclass
      and pg_get_constraintdef(oid) ilike '%pilot%')
union all select 'pilot_rls_enabled',
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('public.pilot_profiles'::regclass,
                  'public.pilot_services'::regclass,
                  'public.pilot_inquiries'::regclass))
union all select 'pilot_service_role_grant', has_table_privilege('service_role','public.pilot_profiles','select') and has_table_privilege('service_role','public.pilot_services','select') and has_table_privilege('service_role','public.pilot_inquiries','select')
union all select 'pilot_indexes',
  (select count(*) >= 5 from pg_indexes
    where schemaname = 'public' and indexname like 'pilot_%_idx');
