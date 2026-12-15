-- Paid booking stuck at pending_payment: legacy bookings/payouts tables
-- may carry CHECK constraints on status from an earlier iteration that
-- reject the app's values ('scheduled', etc.), so the confirm patch
-- (webhook + /api/confirm-booking) fails or matches nothing.
-- Drop any check constraint touching status on bookings/payouts and
-- re-add the app's. Idempotent. Run in Supabase SQL editor for
-- project rybrfcktxcvocigvdnui, then revisit My bookings — the
-- confirm fallback retries and flips the paid booking to scheduled.

do $$
declare r record;
begin
  for r in
    select con.conname, rel.relname as table_name
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname in ('bookings','payouts')
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%status%'
  loop
    execute format('alter table public.%I drop constraint %I',
                   r.table_name, r.conname);
  end loop;
end $$;

alter table public.bookings
  add constraint bookings_status_check
  check (status in ('pending_payment','pending','scheduled','completed',
                    'disputed','cancelled'));

alter table public.payouts
  add constraint payouts_status_check
  check (status in ('pending','paid','failed','held'));

notify pgrst, 'reload schema';
