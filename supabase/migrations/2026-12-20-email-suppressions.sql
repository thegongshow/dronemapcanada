-- CASL unsubscribe suppression list. Run before public advertising.
-- Invite/referral/onboarding-reminder sends (the email types carrying
-- List-Unsubscribe) check this table server-side and skip suppressed
-- addresses. Transactional booking/receipt/payout notices are not
-- suppressed by this list.
begin;
create table if not exists public.email_suppressions (
  email text primary key,
  source text,
  created_at timestamptz not null default now()
);
alter table public.email_suppressions enable row level security;
revoke all on public.email_suppressions from anon, authenticated;
grant all on public.email_suppressions to service_role;
notify pgrst, 'reload schema';
select 'email_suppressions_table' as check_name,
  to_regclass('public.email_suppressions') is not null as ok
union all select 'email_suppressions_no_client_select',
  not has_table_privilege('anon', 'public.email_suppressions', 'select')
  and not has_table_privilege('authenticated', 'public.email_suppressions', 'select')
union all select 'email_suppressions_service_role',
  has_table_privilege('service_role', 'public.email_suppressions', 'select')
  and has_table_privilege('service_role', 'public.email_suppressions', 'insert');
commit;
