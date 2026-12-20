-- Drone Map Canada — in-person drone rental add-on (2026-12-20)
-- Providers may offer their own drone during a training / flight-review
-- session, in person with the registered owner present. Never a
-- standalone or take-home rental. Idempotent. Expect 6 rows, ok=true.

alter table public.provider_profiles
  add column if not exists drone_rental_enabled boolean not null default false,
  add column if not exists drone_rental_type text,
  add column if not exists drone_rental_price_cents integer,
  add column if not exists drone_rental_unit text not null default 'flat_booking',
  add column if not exists drone_rental_notes text;

-- Booking snapshot: later rental edits never rewrite a booking.
alter table public.bookings
  add column if not exists drone_rental_selected boolean not null default false,
  add column if not exists drone_rental_type text,
  add column if not exists drone_rental_price_cents integer,
  add column if not exists drone_rental_unit text,
  add column if not exists drone_rental_unit_price_cents integer,
  add column if not exists drone_rental_billed_hours integer,
  add column if not exists drone_rental_notes text,
  add column if not exists drone_rental_terms_ack_at timestamptz;

-- Keep the unit vocabulary tight without failing on legacy rows.
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'provider_profiles_drone_rental_unit_check') then
    alter table public.provider_profiles
      add constraint provider_profiles_drone_rental_unit_check
      check (drone_rental_unit in ('flat_booking','hour'));
  end if;
  if not exists (select 1 from pg_constraint
                 where conname = 'bookings_drone_rental_unit_check') then
    alter table public.bookings
      add constraint bookings_drone_rental_unit_check
      check (drone_rental_unit is null or drone_rental_unit in ('flat_booking','hour'));
  end if;
end $$;

-- Server-only access pattern matches the rest of the marketplace:
-- the API uses service_role; public rental display goes through it.
grant select, insert, update, delete
  on public.provider_profiles, public.bookings to service_role;
notify pgrst, 'reload schema';

select 'provider_rental_columns' as check_name,
  (select count(*) = 5 from information_schema.columns
   where table_schema='public' and table_name='provider_profiles'
     and column_name in ('drone_rental_enabled','drone_rental_type',
       'drone_rental_price_cents','drone_rental_unit','drone_rental_notes')) as ok
union all select 'booking_rental_snapshot_columns',
  (select count(*) = 8 from information_schema.columns
   where table_schema='public' and table_name='bookings'
     and column_name in ('drone_rental_selected','drone_rental_type',
       'drone_rental_price_cents','drone_rental_unit',
       'drone_rental_unit_price_cents','drone_rental_billed_hours',
       'drone_rental_notes','drone_rental_terms_ack_at'))
union all select 'rental_unit_constraints',
  (select count(*) = 2 from pg_constraint
   where conname in ('provider_profiles_drone_rental_unit_check',
                     'bookings_drone_rental_unit_check'))
union all select 'provider_profiles_service_role_grant',
  has_table_privilege('service_role','public.provider_profiles','select')
  and has_table_privilege('service_role','public.provider_profiles','update')
union all select 'bookings_service_role_grant',
  has_table_privilege('service_role','public.bookings','select')
  and has_table_privilege('service_role','public.bookings','insert')
  and has_table_privilege('service_role','public.bookings','update')
union all select 'rental_defaults_off',
  coalesce((select column_default like '%false%'
            from information_schema.columns
            where table_schema='public' and table_name='provider_profiles'
              and column_name='drone_rental_enabled'), false);
