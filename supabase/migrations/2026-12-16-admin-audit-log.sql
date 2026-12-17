-- Admin activity audit log (2026-12-16)
-- Who (platform / provincial admin) did what, when. Service-role
-- only; the site degrades gracefully before this runs (actions
-- still work, logging is a silent no-op).
-- Run once in Supabase SQL Editor. Expect 3 rows, all ok=true.

create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  actor_user_id uuid,
  actor_email text,
  actor_role text,
  province text,
  action text not null,
  target text,
  details text
);
create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);
alter table public.admin_audit_log enable row level security;
revoke all on public.admin_audit_log from anon, authenticated;
grant all on public.admin_audit_log to service_role;

comment on table public.admin_audit_log is
  'Platform/provincial admin activity: who did what (service-role only)';

select 'admin_audit_log_table' as check_name,
  to_regclass('public.admin_audit_log') is not null as ok
union all
select 'admin_audit_log_rls',
  (select relrowsecurity from pg_class
    where oid = 'public.admin_audit_log'::regclass)
union all
select 'admin_audit_log_columns',
  (select count(*) = 9 from information_schema.columns
    where table_schema='public' and table_name='admin_audit_log'
      and column_name in ('id','created_at','actor_user_id','actor_email',
        'actor_role','province','action','target','details'));
