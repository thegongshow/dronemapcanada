-- Provider onboarding visibility (2026-12-16)
-- Records when an account starts reviewer onboarding so platform /
-- provincial admins can see incomplete providers (no profile yet,
-- unverified, or Stripe not linked) and get one-time alerts.
-- Run once in Supabase SQL Editor. Expect 3 rows, all ok=true.
-- Code degrades gracefully before this runs (profile-based
-- incompleteness still lists in Admin → Providers).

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

comment on table public.provider_onboarding is
  'Reviewer onboarding intent: started / profile created / admin alerted (service-role only)';

select 'provider_onboarding_table' as check_name,
  to_regclass('public.provider_onboarding') is not null as ok
union all
select 'provider_onboarding_rls',
  (select relrowsecurity from pg_class
    where oid = 'public.provider_onboarding'::regclass)
union all
select 'provider_onboarding_columns',
  (select count(*) = 7 from information_schema.columns
    where table_schema='public' and table_name='provider_onboarding'
      and column_name in ('user_id','province','source','started_at',
        'profile_created_at','alerted_at','created_alerted_at'));
