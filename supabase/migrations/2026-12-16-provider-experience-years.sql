-- Provider experience start years: display auto-updates yearly.
-- years_experience remains as legacy reviewing-years fallback.
alter table public.provider_profiles
  add column if not exists industry_since_year int
    check (industry_since_year is null or industry_since_year between 1950 and 2100),
  add column if not exists reviewer_since_year int
    check (reviewer_since_year is null or reviewer_since_year between 1950 and 2100);
-- Backfill reviewer start year from legacy years_experience.
update public.provider_profiles
set reviewer_since_year = extract(year from now())::int - years_experience
where reviewer_since_year is null and years_experience is not null and years_experience > 0;
