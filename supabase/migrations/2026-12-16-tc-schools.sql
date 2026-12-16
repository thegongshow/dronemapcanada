-- Transport Canada self-declared flight schools.
-- PRIVATE, platform-admin only: school names, locations, managers,
-- notes and affiliations are never shown to candidates, providers,
-- provincial admins, or the public. Admin-editable list: each school
-- sits in a province (manager_email / manager_user_id). The platform
-- admin assigns providers to a school; flight-review completions
-- silently record which
-- school the review was submitted under, plus the TC reference number,
-- because Transport Canada does not send submission results back to the
-- school through the Drone Management Portal. Idempotent: safe to re-run.
create table if not exists public.tc_schools (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  province text not null,
  manager_email text,
  notify_email text,
  manager_user_id uuid,
  active boolean not null default true,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Company notification emails (private, comma-separated list): where
-- the completion notice (school submitted under + TC reference) is
-- sent for this school. Precision RPAS Thermal Ltd gets both
-- robin.bloch@precisionrpas.ca and info@precisionrpas.ca.
alter table public.tc_schools
  add column if not exists notify_email text;

create index if not exists tc_schools_province_idx
  on public.tc_schools (province, active, name);
create unique index if not exists tc_schools_name_province_idx
  on public.tc_schools (lower(name), province);

-- Provider affiliation (id + denormalized name so records stay readable
-- even if a school is later renamed or removed).
alter table public.provider_profiles
  add column if not exists tc_school_id uuid references public.tc_schools(id) on delete set null,
  add column if not exists tc_school_name text;

-- Completion snapshot: school the flight review was submitted under.
alter table public.bookings
  add column if not exists completion_school_id uuid references public.tc_schools(id) on delete set null,
  add column if not exists completion_school_name text;

alter table public.service_records
  add column if not exists completion_school_id uuid,
  add column if not exists completion_school_name text;

-- Keep the service-record trigger carrying the school snapshot.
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
    completion_school_id, completion_school_name,
    notes, subtotal_cents, tax_cents, total_cents, provider_cents,
    province_cents, candidate_confirmed, booking_status, updated_at)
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
    completion_school_id = excluded.completion_school_id,
    completion_school_name = excluded.completion_school_name,
    notes = excluded.notes,
    candidate_confirmed = excluded.candidate_confirmed,
    booking_status = excluded.booking_status,
    updated_at = now();
  return new;
end $$;

-- Seed the two schools Robin provided 2026-12-16 (private notes carry
-- location/people). Idempotent; fills blanks without overwriting
-- later admin edits. Cross-province submission is allowed: a review
-- in one province may be submitted under a school in another.
insert into public.tc_schools (name, province, manager_email, notify_email, notes, active)
values
  ('Precision RPAS Thermal Ltd', 'BC', 'bc@dronemapcanada.ca',
   'robin.bloch@precisionrpas.ca, info@precisionrpas.ca',
   'Pitt Meadows, BC — Robin Bloch, Director of Operations; Curtis Harrison, CEO', true),
  ('Stren Aviation Services', 'ON', 'on@dronemapcanada.ca',
   'strenaviationservices@gmail.com',
   'Vaughan, Ontario — Scott Stren, Chief Pilot', true)
on conflict (lower(name), province) do update set
  manager_email = coalesce(public.tc_schools.manager_email, excluded.manager_email),
  -- Keep existing addresses, append any seeded ones not present yet
  -- (so info@precisionrpas.ca is added to an existing Precision row).
  notify_email = case
    when public.tc_schools.notify_email is null
      or btrim(public.tc_schools.notify_email) = ''
      then excluded.notify_email
    when lower(public.tc_schools.notify_email) like
      '%' || lower(split_part(excluded.notify_email, ',', 2)) || '%'
      or split_part(excluded.notify_email, ',', 2) = ''
      then public.tc_schools.notify_email
    else public.tc_schools.notify_email || ', ' ||
      btrim(split_part(excluded.notify_email, ',', 2))
  end,
  notes = coalesce(public.tc_schools.notes, excluded.notes);

-- Assign the known reviewers (only when unassigned, so later admin
-- changes are preserved).
update public.provider_profiles pp
set tc_school_id = s.id, tc_school_name = s.name
from public.tc_schools s
where pp.tc_school_id is null
  and ((lower(pp.display_name) = 'robin bloch' and upper(pp.province) = 'BC'
        and lower(s.name) = 'precision rpas thermal ltd' and s.province = 'BC')
    or (lower(pp.display_name) = 'scott stren' and upper(pp.province) = 'ON'
        and lower(s.name) = 'stren aviation services' and s.province = 'ON'));

-- Schools are private and managed server-side (service role) only.
-- No anon/authenticated read access; all reads/writes go through
-- platform-admin API actions. Affiliation/completion school columns
-- are likewise revoked from direct client reads.
alter table public.tc_schools enable row level security;
revoke all on public.tc_schools from anon, authenticated;
grant all on public.tc_schools to service_role;
drop policy if exists tc_schools_read on public.tc_schools;
revoke select (tc_school_id, tc_school_name)
  on public.provider_profiles from anon, authenticated;
revoke select (completion_school_id, completion_school_name)
  on public.bookings from anon, authenticated;
revoke select (completion_school_id, completion_school_name)
  on public.service_records from anon, authenticated;

notify pgrst, 'reload schema';
