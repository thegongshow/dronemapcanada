-- Drone Map Canada — provider taxes migration
-- Run once in Supabase SQL editor (project dronemapcanada).
-- Providers with a tax number can charge GST/HST/PST/QST; rates default by
-- province in the front end and are stored per provider as JSON:
--   tax_rates = [{"label":"GST","rate":5},{"label":"PST","rate":7}]
-- Bookings store the full breakdown:
--   tax_breakdown = [{"label":"GST","rate":5,"cents":1250}, ...]
-- Money = integer cents CAD. total_cents = subtotal_cents + tax_cents.
-- The 70/30 payout split applies to subtotal_cents; tax_cents is paid to
-- the provider in full to remit.

alter table public.provider_profiles
  add column if not exists tax_number text,
  add column if not exists charge_taxes boolean not null default false,
  add column if not exists tax_rates jsonb not null default '[]'::jsonb;

alter table public.bookings
  add column if not exists subtotal_cents int,
  add column if not exists tax_cents int not null default 0,
  add column if not exists tax_breakdown jsonb not null default '[]'::jsonb;

-- Backfill existing bookings: everything was pre-tax.
update public.bookings
   set subtotal_cents = total_cents
 where subtotal_cents is null;

alter table public.bookings
  alter column subtotal_cents set not null;
