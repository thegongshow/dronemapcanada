-- Candidate contact details for bookings (2026-12-16).
-- Run once in the Supabase SQL editor. The site requires candidate
-- email + phone at checkout and falls back gracefully before this runs,
-- but the phone is only stored once this column exists.
-- Privacy: candidate_email, candidate_phone and notes are private to
-- the assigned reviewer, the platform admin, and the candidate.
-- /api my_bookings strips them for province-desk-only viewers, and
-- they are never included in the public catalogue.
alter table public.bookings
  add column if not exists candidate_phone text;

comment on column public.bookings.candidate_phone is
  'Private candidate phone: assigned reviewer + platform admin only.';
comment on column public.bookings.candidate_email is
  'Private candidate email: assigned reviewer + platform admin only.';
comment on column public.bookings.notes is
  'Private candidate notes: assigned reviewer + platform admin only.';
