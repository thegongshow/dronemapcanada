-- Link Robin Bloch's seeded provider profile (Kelowna) to Robin's
-- platform-admin account so Provider Studio, bookings, records and
-- payouts resolve to the same user. Idempotent; never steals a profile
-- already linked to a different user, and never changes the admin role.
-- (The claim-provider API also self-heals this on Robin's next sign-in;
-- this migration applies it immediately.)
do $$
declare
  admin_id uuid;
  provider_id uuid := '11111111-1111-4111-8111-111111111111';
begin
  select id into admin_id
  from public.profiles
  where lower(email) in ('therealrobinbloch@gmail.com',
                         'admin@dronemapcanada.ca')
  order by (role = 'platform_admin') desc,
           (lower(email) = 'therealrobinbloch@gmail.com') desc
  limit 1;

  if admin_id is null then
    raise notice 'No Robin admin profile found yet; sign up first, then re-run.';
    return;
  end if;

  update public.provider_profiles
  set user_id = admin_id, invited_email = null
  where id = provider_id
    and (user_id is null or user_id = admin_id);

  update public.services
  set provider_user_id = admin_id
  where provider_id = provider_id and provider_user_id is null;

  update public.bookings
  set provider_user_id = admin_id
  where provider_id = provider_id and provider_user_id is null;

  update public.payouts p
  set provider_user_id = admin_id
  from public.bookings b
  where p.booking_id = b.id
    and b.provider_id = provider_id
    and p.provider_user_id is null;
end $$;

notify pgrst, 'reload schema';
