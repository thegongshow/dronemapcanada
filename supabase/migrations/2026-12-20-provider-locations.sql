-- Drone Map Canada — provider flight-review locations (2026-12-20)
-- Named locations chosen by address/GPS pin, with notes and a public
-- precision choice. Exact address/notes stay private until a booking
-- is confirmed unless the provider chooses exact public display.
-- Idempotent: safe to run more than once. Expect 6 rows, all ok=true.

create table if not exists public.provider_locations (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references public.provider_profiles(id) on delete cascade,
  provider_user_id uuid,
  name text not null,
  address text,
  city text,
  province text,
  postal_code text,
  lat double precision,
  lng double precision,
  notes text,
  public_precision text not null default 'area'
    check (public_precision in ('area','exact')),
  is_default boolean not null default false,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.provider_locations
  add column if not exists provider_user_id uuid,
  add column if not exists address text,
  add column if not exists city text,
  add column if not exists province text,
  add column if not exists postal_code text,
  add column if not exists lat double precision,
  add column if not exists lng double precision,
  add column if not exists notes text,
  add column if not exists public_precision text not null default 'area',
  add column if not exists is_default boolean not null default false,
  add column if not exists sort_order integer not null default 0,
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();
create index if not exists provider_locations_provider_idx
  on public.provider_locations (provider_id, sort_order, created_at);
create unique index if not exists provider_locations_one_default_idx
  on public.provider_locations (provider_id) where is_default;

-- Booking snapshot: later location edits never rewrite a booking.
alter table public.bookings
  add column if not exists location_id uuid,
  add column if not exists location_name text,
  add column if not exists location_address text,
  add column if not exists location_city text,
  add column if not exists location_province text,
  add column if not exists location_lat double precision,
  add column if not exists location_lng double precision,
  add column if not exists location_notes text;

alter table public.provider_locations enable row level security;
revoke all on public.provider_locations from anon, authenticated;
grant all on public.provider_locations to service_role;
notify pgrst, 'reload schema';

select 'provider_locations_table' as check_name,
  to_regclass('public.provider_locations') is not null as ok
union all select 'provider_locations_columns',
  (select count(*) = 9 from information_schema.columns
   where table_schema='public' and table_name='provider_locations'
     and column_name in ('name','address','city','province','lat','lng',
       'notes','public_precision','is_default'))
union all select 'bookings_location_columns',
  (select count(*) = 8 from information_schema.columns
   where table_schema='public' and table_name='bookings'
     and column_name in ('location_id','location_name','location_address',
       'location_city','location_province','location_lat','location_lng',
       'location_notes'))
union all select 'provider_locations_rls',
  coalesce((select relrowsecurity from pg_class
    where oid = to_regclass('public.provider_locations')), false)
union all select 'provider_locations_service_role_grant',
  has_table_privilege('service_role','public.provider_locations','select')
  and has_table_privilege('service_role','public.provider_locations','insert')
  and has_table_privilege('service_role','public.provider_locations','update')
  and has_table_privilege('service_role','public.provider_locations','delete')
union all select 'provider_locations_indexes',
  to_regclass('public.provider_locations_provider_idx') is not null
  and to_regclass('public.provider_locations_one_default_idx') is not null;
