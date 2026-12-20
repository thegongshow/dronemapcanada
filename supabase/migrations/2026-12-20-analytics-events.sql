-- Privacy-safe aggregate analytics. No PII columns by design.
create table if not exists public.analytics_events (
  id bigint generated always as identity primary key,
  event text not null check (event in (
    'page_view','map_pin_click','provider_view','service_view',
    'booking_started','checkout_started','booking_confirmed',
    'pilot_view','pilot_quote_started','pilot_quote_sent',
    'onboarding_started','onboarding_step','message_sent')),
  route_bucket text not null default 'other',
  province text not null default '',
  category text not null default '',
  language text not null default 'en' check (language in ('en','fr')),
  created_at timestamptz not null default now()
);
create index if not exists analytics_events_created_idx
  on public.analytics_events(created_at desc);
create index if not exists analytics_events_event_idx
  on public.analytics_events(event, created_at desc);
alter table public.analytics_events enable row level security;
revoke all on public.analytics_events from anon, authenticated;
grant all on public.analytics_events to service_role;
-- Retention: delete aggregate rows older than 13 months when run.
delete from public.analytics_events where created_at < now() - interval '13 months';
select 'analytics_table' as check_name, to_regclass('public.analytics_events') is not null as ok
union all select 'analytics_rls', coalesce((select relrowsecurity from pg_class where oid='public.analytics_events'::regclass),false)
union all select 'analytics_no_anon', not has_table_privilege('anon','public.analytics_events','select');
