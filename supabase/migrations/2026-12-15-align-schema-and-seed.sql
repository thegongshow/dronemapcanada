-- Align live DB (pre-existing tables with different columns; services and
-- provider_profiles empty, provider_payout_accounts missing) with the app
-- schema, then seed Robin Bloch (Kelowna) + Scott Stren (Toronto) services.
-- Idempotent. Run in Supabase SQL editor for project rybrfcktxcvocigvdnui.

create extension if not exists pgcrypto;

-- Legacy tables carry NOT NULL columns the app doesn't use (e.g.
-- provider_profiles.business_name). Relax them (except id) so app/seed
-- inserts don't fail; the app enforces required fields itself.
do $$
declare r record;
begin
  for r in
    select table_name, column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name in ('provider_profiles','services','bookings')
      and is_nullable = 'NO'
      and column_name <> 'id'
  loop
    execute format('alter table public.%I alter column %I drop not null',
                   r.table_name, r.column_name);
  end loop;
end $$;

alter table public.provider_profiles add column if not exists business_name text;

alter table public.provider_profiles add column if not exists user_id uuid;
alter table public.provider_profiles add column if not exists invited_email text;
alter table public.provider_profiles add column if not exists display_name text;
alter table public.provider_profiles add column if not exists avatar_url text;
alter table public.provider_profiles add column if not exists bio text;
alter table public.provider_profiles add column if not exists credentials text[] default '{}';
alter table public.provider_profiles add column if not exists languages text[] default '{}';
alter table public.provider_profiles add column if not exists pilot_certificate text;
alter table public.provider_profiles add column if not exists roc_a_examiner boolean default false;
alter table public.provider_profiles add column if not exists province text;
alter table public.provider_profiles add column if not exists city text;
alter table public.provider_profiles add column if not exists service_area text;
alter table public.provider_profiles add column if not exists lat double precision;
alter table public.provider_profiles add column if not exists lng double precision;
alter table public.provider_profiles add column if not exists years_experience int;
alter table public.provider_profiles add column if not exists availability jsonb default '[]'::jsonb;
alter table public.provider_profiles add column if not exists tax_number text;
alter table public.provider_profiles add column if not exists charge_taxes boolean default false;
alter table public.provider_profiles add column if not exists tax_rates jsonb default '[]'::jsonb;
alter table public.provider_profiles add column if not exists verified boolean default false;
alter table public.provider_profiles add column if not exists suspended boolean default false;
alter table public.provider_profiles add column if not exists rating numeric(2,1) default 0;
alter table public.provider_profiles add column if not exists review_count int default 0;
alter table public.provider_profiles add column if not exists created_at timestamptz default now();
alter table public.provider_profiles add column if not exists updated_at timestamptz default now();

create table if not exists public.provider_payout_accounts (
  user_id uuid primary key,
  stripe_account_id text,
  stripe_onboarding_complete boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.provider_payout_accounts enable row level security;

alter table public.services add column if not exists provider_id uuid;
alter table public.services add column if not exists provider_user_id uuid;
alter table public.services add column if not exists provider_name text;
alter table public.services add column if not exists title text;
alter table public.services add column if not exists description text;
alter table public.services add column if not exists includes text[] default '{}';
alter table public.services add column if not exists service_type text;
alter table public.services add column if not exists offering_key text;
alter table public.services add column if not exists price_cents int;
alter table public.services add column if not exists price_unit text default 'flat';
alter table public.services add column if not exists duration_min int default 60;
alter table public.services add column if not exists province text;
alter table public.services add column if not exists city text;
alter table public.services add column if not exists lat double precision;
alter table public.services add column if not exists lng double precision;
alter table public.services add column if not exists image_url text;
alter table public.services add column if not exists tags text[] default '{}';
alter table public.services add column if not exists is_active boolean default true;
alter table public.services add column if not exists rating numeric(2,1) default 0;
alter table public.services add column if not exists review_count int default 0;
alter table public.services add column if not exists bookings_count int default 0;
alter table public.services add column if not exists created_at timestamptz default now();
alter table public.services add column if not exists updated_at timestamptz default now();

alter table public.bookings add column if not exists candidate_id uuid;
alter table public.bookings add column if not exists service_id uuid;
alter table public.bookings add column if not exists provider_id uuid;
alter table public.bookings add column if not exists provider_user_id uuid;
alter table public.bookings add column if not exists service_title text;
alter table public.bookings add column if not exists provider_name text;
alter table public.bookings add column if not exists province text;
alter table public.bookings add column if not exists city text;
alter table public.bookings add column if not exists scheduled_date date;
alter table public.bookings add column if not exists scheduled_time time;
alter table public.bookings add column if not exists duration_min int;
alter table public.bookings add column if not exists subtotal_cents int;
alter table public.bookings add column if not exists tax_cents int default 0;
alter table public.bookings add column if not exists tax_breakdown jsonb default '[]'::jsonb;
alter table public.bookings add column if not exists total_cents int;
alter table public.bookings add column if not exists status text default 'pending_payment';
alter table public.bookings add column if not exists notes text;
alter table public.bookings add column if not exists candidate_name text;
alter table public.bookings add column if not exists candidate_email text;
alter table public.bookings add column if not exists aircraft text;
alter table public.bookings add column if not exists stripe_checkout_session_id text;
alter table public.bookings add column if not exists stripe_payment_intent_id text;
alter table public.bookings add column if not exists paid_at timestamptz;
alter table public.bookings add column if not exists completed_at timestamptz;
alter table public.bookings add column if not exists tc_reference_number text;
alter table public.bookings add column if not exists candidate_confirmed boolean default false;
alter table public.bookings add column if not exists dispute_reason text;
alter table public.bookings add column if not exists dispute_window_ends timestamptz;
alter table public.bookings add column if not exists payout_released boolean default false;
alter table public.bookings add column if not exists created_at timestamptz default now();
alter table public.bookings add column if not exists updated_at timestamptz default now();

-- Seed providers (deterministic ids; claimable later via invited_email).
insert into public.provider_profiles
  (id, display_name, business_name, city, province, lat, lng, years_experience, verified, roc_a_examiner, pilot_certificate, bio, credentials, languages)
values
  ('11111111-1111-4111-8111-111111111111','Robin Bloch','Robin Bloch','Kelowna','BC',49.888,-119.496,6,true,true,'level_1_complex',
   'Kelowna-based Transport Canada flight reviewer helping Okanagan pilots earn and keep their Advanced and Level 1 Complex certification.',
   array['Transport Canada Flight Reviewer','Advanced Operations','Level 1 Complex','ROC-A Examiner'], array['English']),
  ('22222222-2222-4222-8222-222222222222','Scott Stren','Scott Stren','Toronto','ON',43.653,-79.383,2,true,true,'level_1_complex',
   'Toronto-based flight reviewer with 2 years of experience preparing GTA pilots for Advanced and Level 1 Complex operations.',
   array['Transport Canada Flight Reviewer','Advanced Operations','Level 1 Complex','ROC-A Examiner'], array['English'])
on conflict (id) do update set display_name=excluded.display_name,
  business_name=excluded.business_name, city=excluded.city,
  province=excluded.province, verified=true;

-- Seed the five preset services per provider.
insert into public.services
  (id, provider_id, provider_name, title, service_type, offering_key, price_cents, price_unit, duration_min, province, city, lat, lng, is_active)
select
  (case p.id when '11111111-1111-4111-8111-111111111111' then 'a1111111-1111-4111-8111-11111111111' else 'a2222222-2222-4222-8222-22222222222' end || o.n)::uuid,
  p.id, p.display_name, o.title, o.service_type, o.offering_key, o.price_cents, o.price_unit,
  case when p.display_name='Scott Stren' and o.offering_key='adv-review' then 120 else o.duration_min end,
  p.province, p.city, p.lat, p.lng, true
from public.provider_profiles p
cross join (values
  ('1','ROC-A Exam','roc_a_exam','roc-a',4500,'flat',40),
  ('2','Level 1 Complex Flight Review','flight_review','l1-review',45000,'flat',150),
  ('3','Level 1 Prep Training','prep_session','l1-prep',17500,'hour',60),
  ('4','Advanced Flight Review','flight_review','adv-review',25000,'flat',90),
  ('5','Advanced Prep Training','prep_session','adv-prep',17500,'hour',60)
) as o(n,title,service_type,offering_key,price_cents,price_unit,duration_min)
where p.id in ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222')
on conflict (id) do update set title=excluded.title, price_cents=excluded.price_cents,
  duration_min=excluded.duration_min, is_active=true;

grant select on public.provider_profiles, public.services to anon, authenticated;
grant select, insert, update, delete on public.provider_payout_accounts to service_role;
grant all on public.provider_profiles, public.services, public.bookings to service_role;
notify pgrst, 'reload schema';
