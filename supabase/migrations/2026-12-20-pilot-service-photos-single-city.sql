-- Hire a Pilot service photos + single service-city pin (2026-12-20)
-- Run once in Supabase SQL editor. Expected: 5 rows, ok = true.
-- Safe to rerun. Flight reviews/training stay in the reviewer
-- network: matching pilot services are deactivated, not deleted.
-- Extra pilot service-area pins are cleared; the profile city is
-- the one Hire a Pilot pin.

alter table public.pilot_services
  add column if not exists photo_url text;

-- Recover any photo saved through the pre-migration marker fallback.
update public.pilot_services
   set photo_url = substring(description from
         '\[\[dmc-service-photo:([^\]]+)\]\]'),
       description = nullif(btrim(regexp_replace(description,
         '\n?\[\[dmc-service-photo:[^\]]+\]\]', '', 'g')), '')
 where description like '%[[dmc-service-photo:%'
   and photo_url is null;

update public.pilot_services
   set is_active = false
 where is_active
   and (category_key ~* '(flight[- ]?review|training|roc[- ]?a)'
        or title ~* '(flight[ -]?review|reviewer rating|roc[ -]?a|pilot (training|exam|certification)|flight training|drone training|training (course|program|programme)|prep(aration)? training|advanced (prep|flight)|level ?1 (complex )?(prep|flight)|examen en vol|formation (de|des|au|en)|cours de formation)');

update public.pilot_profiles
   set service_areas = '[]'::jsonb
 where service_areas is distinct from '[]'::jsonb;

grant all on public.pilot_profiles, public.pilot_services,
  public.pilot_inquiries to service_role;
notify pgrst, 'reload schema';

select 'pilot_service_photo_column' as check_name,
  exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'pilot_services'
      and column_name = 'photo_url') as ok
union all select 'pilot_no_active_review_training_services',
  not exists (select 1 from public.pilot_services
    where is_active
      and (category_key ~* '(flight[- ]?review|training|roc[- ]?a)'
           or title ~* '(flight[ -]?review|reviewer rating|roc[ -]?a|pilot (training|exam|certification)|flight training|drone training|training (course|program|programme)|prep(aration)? training|advanced (prep|flight)|level ?1 (complex )?(prep|flight)|examen en vol|formation (de|des|au|en)|cours de formation)'))
union all select 'pilot_single_city_pins',
  not exists (select 1 from public.pilot_profiles
    where service_areas is distinct from '[]'::jsonb)
union all select 'pilot_service_photo_markers_recovered',
  not exists (select 1 from public.pilot_services
    where description like '%[[dmc-service-photo:%')
union all select 'pilot_service_role_grant',
  has_table_privilege('service_role', 'public.pilot_services', 'select');
