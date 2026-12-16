-- Drone Map Canada split change (2026-12-16)
-- Customer pays service + tax only (no platform booking fee on top).
-- New bookings split 70% provider / 25% province / 5% platform.
-- The platform 5% stays in the platform Stripe balance, covers Stripe
-- processing (approx. 2.9% + 30c), and any remainder accrues to the
-- platform. Legacy bookings with bookings.platform_fee_cents > 0 keep
-- their original terms (70/30 of service+tax + separately charged fee).
--
-- Safe to run once in Supabase SQL Editor. Code also works before this
-- migration (platform_cents writes fall back), but run it so the
-- service-record trigger and stored platform share match the new split.

begin;

alter table public.payouts
  add column if not exists platform_cents int not null default 0
  check (platform_cents >= 0);
alter table public.service_records
  add column if not exists platform_cents int not null default 0
  check (platform_cents >= 0);

comment on column public.bookings.platform_fee_cents is
  'Legacy customer platform booking fee; 0 for bookings from 2026-12-16 (no customer fee)';
comment on column public.bookings.total_cents is
  'Amount charged: subtotal_cents + tax_cents (+ legacy platform_fee_cents on old bookings)';
comment on column public.payouts.platform_cents is
  'Platform retained share: 5% of gross on new bookings (covers Stripe fees, remainder accrues to platform); legacy customer fee on old bookings';
comment on column public.service_records.platform_cents is
  'Platform retained share: 5% of service+tax on new bookings; legacy customer fee on old bookings';
comment on column public.service_records.platform_fee_cents is
  'Legacy mirror of platform_cents for older code/records';

-- One merged service-record trigger, updated split. Preserves the
-- private flight-school snapshot from the combined migration.
create or replace function public.sync_service_record() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  provider_cents integer;
  admin_cents integer;
  platform_cents integer;
  split_base integer;
  fee_cents integer;
begin
  if new.completion_result is null
     or new.status not in ('completed','disputed') then
    return new;
  end if;
  split_base := coalesce(new.subtotal_cents,
    coalesce(new.total_cents,0) - coalesce(new.platform_fee_cents,0))
    + case when new.subtotal_cents is null then 0
           else coalesce(new.tax_cents,0) end;
  fee_cents := coalesce(new.platform_fee_cents,
    greatest(0, coalesce(new.total_cents,0) - split_base));
  if fee_cents > 0 then
    -- Legacy booking: customer already paid the platform fee on top.
    admin_cents := round(split_base * 0.3);
    provider_cents := split_base - admin_cents;
    platform_cents := fee_cents;
  else
    provider_cents := round(split_base * 0.7);
    admin_cents := round(split_base * 0.25);
    platform_cents := split_base - provider_cents - admin_cents;
  end if;
  insert into public.service_records (
    booking_id, provider_id, provider_user_id, provider_name,
    candidate_id, candidate_name, candidate_email, service_title,
    city, province, completion_date, completion_start_time,
    completion_end_time, result, tc_reference_number,
    candidate_pilot_certificate_number, candidate_tc_account_number,
    completion_school_id, completion_school_name,
    notes, subtotal_cents, tax_cents, platform_fee_cents, platform_cents,
    total_cents, provider_cents, province_cents, candidate_confirmed,
    booking_status, updated_at)
  values (
    new.id, new.provider_id, new.provider_user_id, new.provider_name,
    new.candidate_id, new.candidate_name, new.candidate_email,
    new.service_title, new.city, new.province, new.completion_date,
    new.completion_start_time, new.completion_end_time,
    new.completion_result, new.tc_reference_number,
    new.candidate_pilot_certificate_number,
    new.candidate_tc_account_number,
    new.completion_school_id, new.completion_school_name,
    new.completion_notes,
    coalesce(new.subtotal_cents, split_base - coalesce(new.tax_cents,0)),
    coalesce(new.tax_cents, 0), platform_cents, platform_cents,
    new.total_cents, provider_cents, admin_cents,
    coalesce(new.candidate_confirmed, false), new.status, now())
  on conflict (booking_id) do update set
    provider_id = excluded.provider_id,
    provider_user_id = excluded.provider_user_id,
    provider_name = excluded.provider_name,
    candidate_name = excluded.candidate_name,
    candidate_email = excluded.candidate_email,
    service_title = excluded.service_title,
    city = excluded.city,
    province = excluded.province,
    completion_date = excluded.completion_date,
    completion_start_time = excluded.completion_start_time,
    completion_end_time = excluded.completion_end_time,
    result = excluded.result,
    tc_reference_number = excluded.tc_reference_number,
    candidate_pilot_certificate_number =
      excluded.candidate_pilot_certificate_number,
    candidate_tc_account_number = excluded.candidate_tc_account_number,
    completion_school_id = excluded.completion_school_id,
    completion_school_name = excluded.completion_school_name,
    notes = excluded.notes,
    subtotal_cents = excluded.subtotal_cents,
    tax_cents = excluded.tax_cents,
    platform_fee_cents = excluded.platform_fee_cents,
    platform_cents = excluded.platform_cents,
    total_cents = excluded.total_cents,
    provider_cents = excluded.provider_cents,
    province_cents = excluded.province_cents,
    candidate_confirmed = excluded.candidate_confirmed,
    booking_status = excluded.booking_status,
    updated_at = now();
  return new;
end $$;

drop trigger if exists bookings_sync_service_record on public.bookings;
create trigger bookings_sync_service_record
  after insert or update on public.bookings
  for each row execute function public.sync_service_record();

commit;

notify pgrst, 'reload schema';

select 'payouts_platform_cents' as check_name,
  exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'payouts'
      and column_name = 'platform_cents') as ok
union all
select 'service_records_platform_cents',
  exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'service_records'
      and column_name = 'platform_cents');
