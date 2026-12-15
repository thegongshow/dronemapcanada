-- Availability persistence: provider_profiles.availability already exists
-- (jsonb, [{day:0-6,start:"HH:MM",end:"HH:MM"}]); only ticked days are
-- stored, so an unticked day is not bookable. Existing reviewers who
-- never had availability saved (empty/null) get Mon-Fri 09:00-17:00 so
-- they stay bookable until they set their own days in Studio.
alter table public.provider_profiles
  add column if not exists availability jsonb not null default '[]'::jsonb;

update public.provider_profiles
set availability = '[{"day":1,"start":"09:00","end":"17:00"},
                     {"day":2,"start":"09:00","end":"17:00"},
                     {"day":3,"start":"09:00","end":"17:00"},
                     {"day":4,"start":"09:00","end":"17:00"},
                     {"day":5,"start":"09:00","end":"17:00"}]'::jsonb
where availability is null or availability = '[]'::jsonb;

notify pgrst, 'reload schema';
