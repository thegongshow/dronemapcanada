-- Audit hardening (2026-12-15). Run once in Supabase SQL editor.
-- Safe to re-run. The app code that matches this (explicit public
-- columns, server-side tax settings) is already deployed, so running
-- this does not break the live site.

-- 1) Private columns must not be readable with the public anon key or
--    by any signed-in user: provider tax numbers, invited-provider
--    emails (claim target), and provincial admin emails.
revoke select (tax_number, invited_email)
  on public.provider_profiles from anon, authenticated;
revoke select (admin_email, admin_user_id)
  on public.provinces from anon, authenticated;

-- 2) Providers must not self-verify / unsuspend / fake ratings, and
--    nobody may change their profiles.email to impersonate an invitee.
--    Platform admins and the service role are exempt.
create or replace function public.guard_provider_privileged()
returns trigger language plpgsql security definer
set search_path = public as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') = 'service_role'
     or public.is_platform_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.verified := false;
    new.suspended := false;
    new.rating := 0;
    new.review_count := 0;
  else
    new.verified := old.verified;
    new.suspended := old.suspended;
    new.rating := old.rating;
    new.review_count := old.review_count;
    new.user_id := old.user_id;
    new.invited_email := old.invited_email;
  end if;
  return new;
end $$;
drop trigger if exists guard_provider_privileged on public.provider_profiles;
create trigger guard_provider_privileged
  before insert or update on public.provider_profiles
  for each row execute function public.guard_provider_privileged();

create or replace function public.guard_profile_email()
returns trigger language plpgsql security definer
set search_path = public as $$
begin
  if new.email is distinct from old.email
     and coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and not public.is_platform_admin() then
    raise exception 'email changes require platform admin';
  end if;
  return new;
end $$;
drop trigger if exists guard_profile_email on public.profiles;
create trigger guard_profile_email before update on public.profiles
  for each row execute function public.guard_profile_email();

-- 3) Services must belong to the caller's own provider profile, and
--    rating/bookings_count are server-maintained.
drop policy if exists services_insert on public.services;
create policy services_insert on public.services for insert
  with check (
    public.is_platform_admin()
    or (provider_user_id = auth.uid()
        and exists (select 1 from public.provider_profiles p
                    where p.id = provider_id and p.user_id = auth.uid())));
drop policy if exists services_update on public.services;
create policy services_update on public.services for update
  using (provider_user_id = auth.uid() or public.is_platform_admin())
  with check (
    public.is_platform_admin()
    or (provider_user_id = auth.uid()
        and exists (select 1 from public.provider_profiles p
                    where p.id = provider_id and p.user_id = auth.uid())));

create or replace function public.guard_service_privileged()
returns trigger language plpgsql security definer
set search_path = public as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') = 'service_role'
     or public.is_platform_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.rating := 0;
    new.review_count := 0;
    new.bookings_count := 0;
  else
    new.rating := old.rating;
    new.review_count := old.review_count;
    new.bookings_count := old.bookings_count;
    new.provider_id := old.provider_id;
    new.provider_user_id := old.provider_user_id;
  end if;
  return new;
end $$;
drop trigger if exists guard_service_privileged on public.services;
create trigger guard_service_privileged
  before insert or update on public.services
  for each row execute function public.guard_service_privileged();

-- 4) A review must describe its own booking (provider/service/province
--    are copied from the booking, whatever the client sent), and
--    candidates may only delete their own still-pending reviews.
create or replace function public.bind_review_to_booking()
returns trigger language plpgsql security definer
set search_path = public as $$
declare b record;
begin
  select provider_id, provider_user_id, service_id, province
    into b from public.bookings where id = new.booking_id;
  if found then
    new.provider_id := b.provider_id;
    new.provider_user_id := b.provider_user_id;
    new.service_id := b.service_id;
    new.province := b.province;
  end if;
  if new.comment is not null and length(new.comment) > 2000 then
    new.comment := left(new.comment, 2000);
  end if;
  return new;
end $$;
drop trigger if exists bind_review_to_booking on public.reviews;
create trigger bind_review_to_booking before insert on public.reviews
  for each row execute function public.bind_review_to_booking();

drop policy if exists reviews_delete on public.reviews;
create policy reviews_delete on public.reviews for delete
  using ((candidate_id = auth.uid() and status = 'pending')
         or public.is_platform_admin());

-- 5) Service-record split: 30% of the total including tax (the old
--    trigger used 30% of subtotal). Replaces the function body only;
--    the existing trigger keeps calling it.
create or replace function public.sync_service_record() returns trigger
language plpgsql security definer set search_path = public as $$
declare admin_cents integer;
begin
  if new.completion_result is null
     or new.status not in ('completed','disputed') then
    return new;
  end if;
  admin_cents := round(coalesce(new.total_cents, 0) * 0.3);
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
    provider_cents = excluded.provider_cents,
    province_cents = excluded.province_cents,
    candidate_confirmed = excluded.candidate_confirmed,
    booking_status = excluded.booking_status,
    updated_at = now();
  return new;
end $$;

-- 6) One active booking per provider slot (exact start time; the API
--    also checks duration overlap). Partial unique index.
create unique index if not exists bookings_active_slot_idx
  on public.bookings (provider_id, scheduled_date, scheduled_time)
  where status in ('pending_payment', 'scheduled')
    and provider_id is not null;
