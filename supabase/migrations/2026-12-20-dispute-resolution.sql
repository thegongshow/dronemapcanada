-- Dispute resolution metadata (Build 2026-12-20cc). Safe/idempotent.
-- Live schema: bookings, payment_events, payouts,
-- provider_payout_accounts. There are no stripe_payments/jobs tables;
-- this migration never references them. Expect 5 rows, all ok=true.
do $$
begin
  if to_regclass('public.bookings') is not null then
    alter table public.bookings
      add column if not exists dispute_resolved_at timestamptz,
      add column if not exists dispute_resolution text,
      add column if not exists dispute_refund_cents integer,
      add column if not exists stripe_refund_id text;
  end if;

  if to_regclass('public.payouts') is not null then
    alter table public.payouts
      add column if not exists status text default 'pending';
  end if;
end $$;

-- Allow 'refunded' without rejecting any status value already present
-- in live payout rows. Rebuild the status check from the union of the
-- app's known values and every distinct value currently stored.
do $$
declare
  r record;
  allowed text;
begin
  if to_regclass('public.payouts') is null then
    return;
  end if;

  for r in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'payouts'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%status%'
  loop
    execute format('alter table public.payouts drop constraint %I', r.conname);
  end loop;

  select string_agg(quote_literal(v), ', ' order by v)
    into allowed
  from (
    select unnest(array[
      'pending', 'paid', 'failed', 'held', 'refunded',
      'released', 'completed', 'processing', 'cancelled',
      'disputed', 'partially_refunded'
    ]) as v
    union
    select distinct status from public.payouts where status is not null
  ) vals;

  execute format(
    'alter table public.payouts add constraint payouts_status_check '
    'check (status is null or status in (%s))', allowed);
end $$;

-- Server API uses the service role for dispute resolution and payout
-- release. Grant it on every live payment table that exists; skip any
-- absent table instead of failing the whole migration.
do $$
declare
  t text;
begin
  foreach t in array array[
    'bookings', 'payment_events', 'payouts', 'provider_payout_accounts'
  ]
  loop
    if to_regclass('public.' || t) is not null then
      execute format('grant all on public.%I to service_role', t);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

select 'bookings_dispute_columns' as check_name,
  (select count(*) = 4 from information_schema.columns
    where table_schema = 'public' and table_name = 'bookings'
      and column_name in (
        'dispute_resolved_at', 'dispute_resolution',
        'dispute_refund_cents', 'stripe_refund_id')) as ok
union all select 'payout_refunded_status',
  exists(select 1 from pg_constraint
    where conname = 'payouts_status_check'
      and pg_get_constraintdef(oid) ilike '%refunded%')
union all select 'bookings_service_role_grant',
  has_table_privilege('service_role', 'public.bookings', 'select,insert,update,delete')
union all select 'payouts_service_role_grant',
  has_table_privilege('service_role', 'public.payouts', 'select,insert,update,delete')
union all select 'payment_tables_service_role_grant',
  (to_regclass('public.payment_events') is null
    or has_table_privilege('service_role', 'public.payment_events', 'select,insert,update,delete'))
  and (to_regclass('public.provider_payout_accounts') is null
    or has_table_privilege('service_role', 'public.provider_payout_accounts', 'select,insert,update,delete'));
