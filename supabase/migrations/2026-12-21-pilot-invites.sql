-- Pilot (Hire a Pilot) invites: role_invites gains 'pilot' so an
-- invited pilot offering services is stored, emailed, listed and
-- landed as a pilot — not silently downgraded to candidate/customer.
alter table public.role_invites
  drop constraint if exists role_invites_role_check;
alter table public.role_invites
  add constraint role_invites_role_check
  check (role in ('candidate','pilot','provider','province_admin','platform_admin'));

select 'pilot_invite_role_allowed' as check_name,
  exists (select 1 from pg_constraint
    where conname = 'role_invites_role_check'
      and pg_get_constraintdef(oid) ilike '%pilot%') as ok;
