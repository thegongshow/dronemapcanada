-- Supplier tax invoicing (2026-12-16)
-- Provider/school is the supplier on customer receipts/invoices;
-- Drone Map Canada is the booking marketplace only.
-- Run once in Supabase SQL Editor. Expect 3 rows, all ok=true.
-- Code falls back gracefully before this runs (receipts then show
-- provider display name; Studio tax save asks to retry shortly).

alter table public.provider_profiles
  add column if not exists legal_name text;
alter table public.provinces
  add column if not exists legal_name text;
alter table public.provinces
  add column if not exists tax_number text;
alter table public.bookings
  add column if not exists supplier_name text;
alter table public.bookings
  add column if not exists supplier_tax_number text;
alter table public.bookings
  add column if not exists supplier_city text;
alter table public.bookings
  add column if not exists supplier_province text;

comment on column public.provider_profiles.legal_name is
  'Supplier legal/company name shown on customer receipt/invoice';
comment on column public.bookings.supplier_name is
  'Snapshot of supplier legal/company name at booking time';
comment on column public.bookings.supplier_tax_number is
  'Snapshot of supplier tax number; set only when tax was charged';
comment on column public.provinces.legal_name is
  'Desk legal/company name behind the 25% provincial share';
comment on column public.provinces.tax_number is
  'Desk tax number for remitting tax in the 25% share';

select 'provider_legal_name' as check_name,
  exists (select 1 from information_schema.columns
    where table_schema='public' and table_name='provider_profiles'
      and column_name='legal_name') as ok
union all
select 'booking_supplier_snapshot',
  (select count(*) = 4 from information_schema.columns
    where table_schema='public' and table_name='bookings'
      and column_name in ('supplier_name','supplier_tax_number',
        'supplier_city','supplier_province'))
union all
select 'province_desk_tax_profile',
  (select count(*) = 2 from information_schema.columns
    where table_schema='public' and table_name='provinces'
      and column_name in ('legal_name','tax_number'));
