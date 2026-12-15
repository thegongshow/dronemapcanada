-- Provider completion details: required before a booking can be completed
-- and its payout released. Notes are optional; everything else mandatory
-- (enforced in /api/complete-booking and the completion form).
-- Idempotent: safe to re-run.
alter table public.bookings add column if not exists completion_date date;
alter table public.bookings add column if not exists completion_start_time time;
alter table public.bookings add column if not exists completion_end_time time;
alter table public.bookings add column if not exists completion_result text;
alter table public.bookings add column if not exists completion_notes text;
alter table public.bookings add column if not exists completion_submitted_at timestamptz;
alter table public.bookings add column if not exists completion_submitted_by uuid;
alter table public.bookings add column if not exists tc_reference_number text;
-- Candidate identifiers recorded at completion (mandatory in form/API).
alter table public.bookings add column if not exists candidate_pilot_certificate_number text;
alter table public.bookings add column if not exists candidate_tc_account_number text;
alter table public.bookings add column if not exists candidate_confirmed boolean not null default false;
alter table public.bookings add column if not exists dispute_window_ends timestamptz;
alter table public.bookings add column if not exists completed_at timestamptz;

do $$ begin
  alter table public.bookings add constraint bookings_completion_result_check
    check (completion_result is null or completion_result in ('pass','fail'));
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.bookings add constraint bookings_completion_times_check
    check (completion_start_time is null or completion_end_time is null
           or completion_end_time > completion_start_time);
exception when duplicate_object then null; end $$;

notify pgrst, 'reload schema';
