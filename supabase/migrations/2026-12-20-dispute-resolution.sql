-- Dispute resolution metadata (Build 2026-12-20cb). Safe/idempotent:
-- adds nullable columns + refunded payout status. Code degrades without
-- it, so running late is fine. Expect 5 rows, all ok=true.
alter table public.bookings
  add column if not exists dispute_resolved_at timestamptz,
  add column if not exists dispute_resolution text,
  add column if not exists dispute_refund_cents integer,
  add column if not exists stripe_refund_id text;
do $$
declare r record;
begin
  for r in
    select con.conname from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname='public' and rel.relname='payouts'
      and con.contype='c'
      and pg_get_constraintdef(con.oid) ilike '%status%'
  loop
    execute format('alter table public.payouts drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.payouts add constraint payouts_status_check
  check (status in ('pending','paid','failed','held','refunded'));
notify pgrst, 'reload schema';
select 'dispute_resolved_at' as check_name,
  exists(select 1 from information_schema.columns
    where table_schema='public' and table_name='bookings'
      and column_name='dispute_resolved_at') as ok
union all select 'dispute_resolution',
  exists(select 1 from information_schema.columns
    where table_schema='public' and table_name='bookings'
      and column_name='dispute_resolution')
union all select 'dispute_refund_cents',
  exists(select 1 from information_schema.columns
    where table_schema='public' and table_name='bookings'
      and column_name='dispute_refund_cents')
union all select 'stripe_refund_id',
  exists(select 1 from information_schema.columns
    where table_schema='public' and table_name='bookings'
      and column_name='stripe_refund_id')
union all select 'payout_refunded_status',
  exists(select 1 from pg_constraint
    where conname='payouts_status_check'
      and pg_get_constraintdef(oid) ilike '%refunded%');
