-- Stripe webhook event dedupe. Run before public advertising.
-- If payment_events already exists with another shape, this adds the
-- columns/index the webhook needs without dropping existing data.
begin;
create table if not exists public.payment_events (
  id text primary key,
  event_type text,
  created_at timestamptz not null default now()
);
alter table public.payment_events add column if not exists event_type text;
alter table public.payment_events add column if not exists created_at timestamptz not null default now();
create unique index if not exists payment_events_id_unique
  on public.payment_events (id);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from anon, authenticated;
grant all on public.payment_events to service_role;
notify pgrst, 'reload schema';
select 'payment_events_table' as check_name,
  to_regclass('public.payment_events') is not null as ok
union all select 'payment_events_no_client_select',
  not has_table_privilege('anon', 'public.payment_events', 'select')
  and not has_table_privilege('authenticated', 'public.payment_events', 'select')
union all select 'payment_events_service_role',
  has_table_privilege('service_role', 'public.payment_events', 'select')
  and has_table_privilege('service_role', 'public.payment_events', 'insert');
commit;
