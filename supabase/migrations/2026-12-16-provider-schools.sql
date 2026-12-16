-- Multiple flight schools per provider.
-- A reviewer may be assigned several Transport Canada self-declared
-- flight schools; at flight-review completion they choose among
-- their assigned schools only (no moonlighting). Private,
-- platform-admin only, like tc_schools itself.
-- provider_profiles.tc_school_id stays as the primary/first school
-- for legacy fallback. Idempotent; safe to re-run.
begin;

create table if not exists public.provider_schools (
  provider_id uuid not null
    references public.provider_profiles(id) on delete cascade,
  tc_school_id uuid not null
    references public.tc_schools(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (provider_id, tc_school_id)
);
create index if not exists provider_schools_school_idx
  on public.provider_schools (tc_school_id);

-- Backfill from the existing single assignment.
insert into public.provider_schools (provider_id, tc_school_id)
select id, tc_school_id from public.provider_profiles
where tc_school_id is not null
on conflict do nothing;

alter table public.provider_schools enable row level security;
revoke all on public.provider_schools from anon, authenticated;
grant all on public.provider_schools to service_role;

select 'provider_schools' as check_name,
  (to_regclass('public.provider_schools') is not null) as ok;
commit;
