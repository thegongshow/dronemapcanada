-- Platform booking fee (2026-12-16).
-- Charged on top of service+tax, grossed up in api/_fees.js to cover
-- Stripe Canada's approx. 2.9% + 30c card fee, retained by the platform.
-- bookings.total_cents = amount charged (subtotal + tax + platform fee).
-- The 70/30 split and payouts.gross_cents remain subtotal + tax only.
-- Code works before this migration (fee derivable as total-subtotal-tax);
-- running it makes the fee explicit in bookings and service_records.
alter table public.bookings
  add column if not exists platform_fee_cents int not null default 0
  check (platform_fee_cents >= 0);
alter table public.service_records
  add column if not exists platform_fee_cents int not null default 0
  check (platform_fee_cents >= 0);
comment on column public.bookings.platform_fee_cents is
  'Platform booking fee retained by Drone Map Canada; excluded from 70/30 split';
comment on column public.bookings.total_cents is
  'Amount charged: subtotal_cents + tax_cents + platform_fee_cents';

-- Service-record trigger: split subtotal+tax, not the charged total.
create or replace function public.sync_service_record() returns trigger
language plpgsql security definer set search_path = public as $$
declare admin_cents integer; split_base integer; fee_cents integer;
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
  admin_cents := round(split_base * 0.3);
  insert into public.service_records (
    booking_id, provider_id, provider_user_id, provider_name,
    candidate_id, candidate_name, candidate_email, service_title,
    city, province, completion_date, completion_start_time,
    completion_end_time, result, tc_reference_number,
    candidate_pilot_certificate_number, candidate_tc_account_number,
    notes, subtotal_cents, tax_cents, platform_fee_cents, total_cents,
    provider_cents, province_cents, candidate_confirmed, booking_status,
    updated_at)
  values (
    new.id, new.provider_id, new.provider_user_id, new.provider_name,
    new.candidate_id, new.candidate_name, new.candidate_email,
    new.service_title, new.city, new.province, new.completion_date,
    new.completion_start_time, new.completion_end_time,
    new.completion_result, new.tc_reference_number,
    new.candidate_pilot_certificate_number,
    new.candidate_tc_account_number, new.completion_notes,
    coalesce(new.subtotal_cents, split_base - coalesce(new.tax_cents,0)),
    coalesce(new.tax_cents, 0), fee_cents, new.total_cents,
    split_base - admin_cents, admin_cents,
    coalesce(new.candidate_confirmed, false), new.status, now())
  on conflict (booking_id) do update set
    result = excluded.result,
    tc_reference_number = excluded.tc_reference_number,
    candidate_pilot_certificate_number =
      excluded.candidate_pilot_certificate_number,
    candidate_tc_account_number = excluded.candidate_tc_account_number,
    notes = excluded.notes,
    subtotal_cents = excluded.subtotal_cents,
    tax_cents = excluded.tax_cents,
    platform_fee_cents = excluded.platform_fee_cents,
    total_cents = excluded.total_cents,
    provider_cents = excluded.provider_cents,
    province_cents = excluded.province_cents,
    candidate_confirmed = excluded.candidate_confirmed,
    booking_status = excluded.booking_status,
    updated_at = now();
  return new;
end $$;
