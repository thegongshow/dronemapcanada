-- Province default flight school (2026-12-21).
-- As provincial administrators are appointed in other provinces, their
-- flight school becomes that province's default. Admin-configurable in
-- Admin -> Settings -> Flight schools ("Default flight school for this
-- province"); at most one default per province. Completion preselects
-- the booking province's default when the reviewer is affiliated with
-- it (reviewer can change). Idempotent.
alter table public.tc_schools
  add column if not exists is_province_default boolean not null default false;

create unique index if not exists tc_schools_one_default_per_province
  on public.tc_schools (province)
  where is_province_default;

-- Current defaults: Precision RPAS (BC) and Stren Aviation (ON).
update public.tc_schools set is_province_default = true
 where province = 'BC' and active is distinct from false
   and lower(name) like '%precision rpas%';
update public.tc_schools set is_province_default = true
 where province = 'ON' and active is distinct from false
   and lower(name) like '%stren aviation%';

select 'province_default_school_column' as check_name,
  exists (select 1 from information_schema.columns
   where table_schema='public' and table_name='tc_schools'
     and column_name='is_province_default') as ok
union all
select 'province_defaults_set',
  (select count(*) from public.tc_schools where is_province_default) >= 1;
