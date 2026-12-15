-- Guest booking (optional account) + delete-account support.
-- Guest bookings have candidate_id null and are claimed by email when
-- the guest later creates/signs into an account with the same address.
-- Account deletion detaches completed records instead of cascade-
-- deleting booking/payment history.

alter table public.bookings alter column candidate_id drop not null;
alter table public.reviews alter column candidate_id drop not null;

do $$
declare c record;
begin
  for c in
    select conname, conrelid::regclass as tbl
    from pg_constraint
    where conrelid in ('public.bookings'::regclass,
                       'public.reviews'::regclass,
                       'public.provider_profiles'::regclass)
      and contype = 'f'
      and confrelid = 'public.profiles'::regclass
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $$;

alter table public.bookings
  add constraint bookings_candidate_id_fkey
  foreign key (candidate_id) references public.profiles (id)
  on delete set null;
alter table public.reviews
  add constraint reviews_candidate_id_fkey
  foreign key (candidate_id) references public.profiles (id)
  on delete set null;
alter table public.provider_profiles
  add constraint provider_profiles_user_id_fkey
  foreign key (user_id) references public.profiles (id)
  on delete set null;

create index if not exists bookings_candidate_email_idx
  on public.bookings (lower(candidate_email))
  where candidate_id is null;

notify pgrst, 'reload schema';
