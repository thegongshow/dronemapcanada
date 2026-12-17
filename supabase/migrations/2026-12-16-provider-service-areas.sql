-- Provider service-area pins (2026-12-16)
-- A provider's profile city/province is the home pin. service_areas
-- holds additional cities they serve, each with its own map pin:
--   [{"city":"Toronto","province":"ON","lat":43.6532,"lng":-79.3832}]
-- Providers manage their own list in Studio; a province desk may
-- add/remove pins in its own province only (server-merged).
-- Run once in Supabase SQL Editor. Expect 2 rows, all ok=true.
-- Code degrades gracefully before this runs (home pin only; saves
-- return "being installed").

alter table public.provider_profiles
  add column if not exists service_areas jsonb not null default '[]'::jsonb;

comment on column public.provider_profiles.service_areas is
  'Additional service-area pins [{city,province,lat,lng}]; home city/province is the primary pin';

select 'provider_service_areas' as check_name,
  exists (select 1 from information_schema.columns
    where table_schema='public' and table_name='provider_profiles'
      and column_name='service_areas') as ok
union all
select 'provider_service_areas_default',
  (select column_default like '%[]%' from information_schema.columns
    where table_schema='public' and table_name='provider_profiles'
      and column_name='service_areas');
