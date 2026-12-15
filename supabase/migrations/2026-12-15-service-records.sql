-- Service records: a durable record is created automatically for every
-- completed flight review / service when the provider submits completion
-- details. Trigger + backfill, so records exist even if the API insert is
-- skipped. Idempotent: safe to re-run.
create table if not exists public.service_records (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references public.bookings(id) on delete cascade,
  provider_id uuid,
  provider_user_id uuid,
  provider_name text,
  candidate_id uuid,
  candidate_name text,
  candidate_email text,
  service_title text,
  city text,
  province text,
  completion_date date,
  completion_start_time time,
  completion_end_time time,
  result text check (result is null or result in ('pass','fail')),
  tc_reference_number text,
  candidate_pilot_certificate_number text,
  candidate_tc_account_number text,
  notes text,
  subtotal_cents integer,
  tax_cents integer,
  total_cents integer,
  provider_cents integer,
  province_cents integer,
  candidate_confirmed boolean not null default false,
  booking_status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists service_records_provider_idx
  on public.service_records (provider_user_id, completion_date desc);
create index if not exists service_records_province_idx
  on public.service_records (province, completion_date desc);

create or replace function public.sync_service_record() returns trigger
language plpgsql security definer set search_path = public as $$
declare admin_cents integer;
begin
  if new.completion_result is null
     or new.status not in ('completed','disputed') then
    return new;
  end if;
  admin_cents := round(coalesce(new.subtotal_cents, new.total_cents, 0) * 0.3);
  insert into public.service_records (
    booking_id, provider_id, provider_user_id, provider_name,
    candidate_id, candidate_name, candidate_email, service_title,
    city, province, completion_date, completion_start_time,
    completion_end_time, result, tc_reference_number,
    candidate_pilot_certificate_number, candidate_tc_account_number,
    notes, subtotal_cents, tax_cents, total_cents, provider_cents,
    province_cents, candidate_confirmed, booking_status, updated_at)
  values (
    new.id, new.provider_id, new.provider_user_id, new.provider_name,
    new.candidate_id, new.candidate_name, new.candidate_email,
    new.service_title, new.city, new.province, new.completion_date,
    new.completion_start_time, new.completion_end_time,
    new.completion_result, new.tc_reference_number,
    new.candidate_pilot_certificate_number,
    new.candidate_tc_account_number, new.completion_notes,
    coalesce(new.subtotal_cents, new.total_cents),
    coalesce(new.tax_cents, 0), new.total_cents,
    coalesce(new.total_cents,0) - admin_cents, admin_cents,
    coalesce(new.candidate_confirmed, false), new.status, now())
  on conflict (booking_id) do update set
    result = excluded.result,
    tc_reference_number = excluded.tc_reference_number,
    candidate_pilot_certificate_number =
      excluded.candidate_pilot_certificate_number,
    candidate_tc_account_number = excluded.candidate_tc_account_number,
    notes = excluded.notes,
    candidate_confirmed = excluded.candidate_confirmed,
    booking_status = excluded.booking_status,
    updated_at = now();
  return new;
end $$;

drop trigger if exists bookings_sync_service_record on public.bookings;
create trigger bookings_sync_service_record
  after insert or update on public.bookings
  for each row execute function public.sync_service_record();

-- Backfill records for bookings already completed.
update public.bookings set status = status
where completion_result is not null
  and status in ('completed','disputed');

alter table public.service_records enable row level security;
grant select on public.service_records to authenticated;
grant all on public.service_records to service_role;

drop policy if exists service_records_provider_read on public.service_records;
create policy service_records_provider_read on public.service_records
  for select to authenticated
  using (provider_user_id = auth.uid() or candidate_id = auth.uid());

drop policy if exists service_records_province_read on public.service_records;
create policy service_records_province_read on public.service_records
  for select to authenticated
  using (province = public.my_province_admin_code());

drop policy if exists service_records_platform_read on public.service_records;
create policy service_records_platform_read on public.service_records
  for select to authenticated
  using (public.is_platform_admin());

notify pgrst, 'reload schema';
