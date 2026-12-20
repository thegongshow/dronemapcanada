-- Account-type invites + onboarding checklist (2026-12-20).
--
-- Why: a provider/candidate invite used to create NO server-side
-- record of the intended role — it travelled only in the invite URL
-- and that browser's localStorage, so invited reviewers signed up
-- as "Pilot / candidate" and stayed mislabelled even after creating
-- their reviewer profile. This gives every invite type the same
-- server-side reservation platform/province invites already had,
-- plus a single-use token (hash only) so the invite link itself
-- proves mailbox control and no second confirmation email is
-- needed, a 30-day expiry, and admin visibility from invite-sent.
--
-- Run once in the Supabase SQL Editor (whole file, one paste).
-- Idempotent — safe to re-run. Expect 6 rows at the end, all
-- ok=true. The site code degrades gracefully before this runs
-- (legacy invite links keep working), but provider invites only
-- stick permanently after it.
--
-- OPTIONAL PREVIEW FIRST: to see exactly who the backfill in
-- Part 3 will promote before applying anything, copy the PREVIEW
-- query in Part 3's comment, run it alone, then run this file.

-- ============================================================
-- Part 1: role_invites for all four account types
-- ============================================================
begin;

create table if not exists public.role_invites (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  role text not null,
  invited_by uuid references public.profiles (id) on delete set null,
  claimed_by uuid references public.profiles (id) on delete set null,
  claimed_at timestamptz,
  created_at timestamptz not null default now()
);

-- Widen the role check from platform_admin-only to all types.
alter table public.role_invites
  drop constraint if exists role_invites_role_check;
alter table public.role_invites
  add constraint role_invites_role_check
  check (role in ('candidate','provider','province_admin','platform_admin'));

-- Invite context: province (desk/provider), greeting names,
-- pre-created provider profile, single-use token hash, expiry,
-- send/resend tracking. All nullable; old rows stay valid.
alter table public.role_invites add column if not exists province text
  references public.provinces (code);
alter table public.role_invites add column if not exists display_name text;
alter table public.role_invites add column if not exists company_name text;
alter table public.role_invites add column if not exists provider_id uuid
  references public.provider_profiles (id) on delete set null;
alter table public.role_invites add column if not exists token_hash text;
alter table public.role_invites add column if not exists expires_at timestamptz
  not null default (now() + interval '30 days');
alter table public.role_invites add column if not exists sent_at timestamptz;
alter table public.role_invites add column if not exists resent_count integer
  not null default 0;

-- One pending invite per email: a newer invite supersedes the
-- older one (the server deletes/replaces; dedupe any historical
-- duplicates first, keeping the newest).
delete from public.role_invites a
 using public.role_invites b
 where a.claimed_at is null and b.claimed_at is null
   and lower(a.email) = lower(b.email)
   and (a.created_at, a.id) < (b.created_at, b.id);
create unique index if not exists role_invites_pending_email_idx
  on public.role_invites (lower(email)) where claimed_at is null;
create index if not exists role_invites_token_hash_idx
  on public.role_invites (token_hash) where token_hash is not null;

-- Service-role only, as before: no client policies, no anon or
-- authenticated access. Invite tokens/roles are never public.
alter table public.role_invites enable row level security;
revoke all on public.role_invites from anon, authenticated;
grant all on public.role_invites to service_role;

-- ============================================================
-- Part 2: availability one-tap confirmation (guided checklist)
-- ============================================================
-- The checklist's availability step is one tap ("these days look
-- good") instead of re-entering the preset Mon-Fri days. The tap
-- is recorded here; saving availability in Studio also sets it.
create table if not exists public.provider_onboarding (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  province text references public.provinces (code),
  source text,
  started_at timestamptz not null default now(),
  profile_created_at timestamptz,
  alerted_at timestamptz,
  created_alerted_at timestamptz
);
alter table public.provider_onboarding
  add column if not exists availability_confirmed_at timestamptz;
alter table public.provider_onboarding enable row level security;
revoke all on public.provider_onboarding from anon, authenticated;
grant all on public.provider_onboarding to service_role;

commit;

-- ============================================================
-- Part 3: backfill already-mislabelled accounts
-- ============================================================
-- PREVIEW (read-only — run alone first if you want the list):
--   select p.email, p.display_name, p.role as current_role,
--     case when pp.id is not null then 'owns provider profile'
--          when ip.id is not null then 'invited profile unclaimed'
--          else 'provider invite in audit log' end as reason,
--     coalesce(pp.display_name, ip.display_name) as provider_name,
--     coalesce(pp.province, ip.province) as province
--   from public.profiles p
--   left join public.provider_profiles pp on pp.user_id = p.id
--   left join public.provider_profiles ip
--     on ip.user_id is null and lower(ip.invited_email) = lower(p.email)
--   where p.role = 'candidate'
--     and (pp.id is not null or ip.id is not null
--          or (select a.action from public.admin_audit_log a
--               where lower(a.target) = lower(p.email)
--                 and a.action like 'invite_%'
--               order by a.created_at desc limit 1) = 'invite_provider')
--   order by reason, p.email;
--
-- REPORT ONLY (not auto-promoted — onboarding intent with no
-- profile/invite evidence; reassign individually in Admin ->
-- Providers -> Account types if wanted):
--   select p.email, p.display_name, o.province, o.source, o.started_at
--   from public.profiles p
--   join public.provider_onboarding o on o.user_id = p.id
--   where p.role = 'candidate'
--     and not exists (select 1 from public.provider_profiles pp
--                      where pp.user_id = p.id);
--
-- APPLY (below, runs with this file): only role='candidate' rows
-- are touched — province/platform admins are NEVER demoted or
-- changed. Evidence, in confidence order: (1) owns a provider
-- profile, (2) an unclaimed invited profile for their email
-- (linked too, mirroring claim-provider), (3) latest invite in
-- the audit log was invite_provider.
begin;

-- (2) Link unclaimed invited profiles (only where the account
-- has no provider profile of its own — never a duplicate).
update public.provider_profiles ip
   set user_id = p.id, invited_email = null
  from public.profiles p
 where ip.user_id is null
   and lower(ip.invited_email) = lower(p.email)
   and p.role = 'candidate'
   and not exists (select 1 from public.provider_profiles pp
                    where pp.user_id = p.id);
update public.services s
   set provider_user_id = pp.user_id
  from public.provider_profiles pp
 where s.provider_id = pp.id and s.provider_user_id is null
   and pp.user_id is not null;
update public.bookings b
   set provider_user_id = pp.user_id
  from public.provider_profiles pp
 where b.provider_id = pp.id and b.provider_user_id is null
   and pp.user_id is not null;

-- (1)+(2)+(3) Promote mislabelled candidates to provider.
-- Guarded so a missing admin_audit_log table cannot fail the
-- whole migration (branches 1-2 still apply via the DO block).
do $$
begin
  if to_regclass('public.admin_audit_log') is not null then
    update public.profiles p set role = 'provider'
     where p.role = 'candidate'
       and (exists (select 1 from public.provider_profiles pp
                     where pp.user_id = p.id)
            or (select a.action from public.admin_audit_log a
                 where lower(a.target) = lower(p.email)
                   and a.action like 'invite_%'
                 order by a.created_at desc limit 1) = 'invite_provider');
    insert into public.admin_audit_log (action, target, details)
    values ('account_type_backfill', 'profiles',
      'candidate -> provider where provider profile / invited profile / provider invite (2026-12-20 fix)');
  else
    update public.profiles p set role = 'provider'
     where p.role = 'candidate'
       and exists (select 1 from public.provider_profiles pp
                    where pp.user_id = p.id);
  end if;
end $$;

commit;

notify pgrst, 'reload schema';

-- Checks: expect 6 rows, all ok=true.
select 'role_invites_table' as check_name,
  to_regclass('public.role_invites') is not null as ok
union all select 'role_invites_roles',
  exists (select 1 from pg_constraint
           where conname = 'role_invites_role_check'
             and pg_get_constraintdef(oid) like '%provider%')
union all select 'role_invites_columns',
  (select count(*) = 8 from information_schema.columns
    where table_schema = 'public' and table_name = 'role_invites'
      and column_name in ('province','display_name','company_name',
        'provider_id','token_hash','expires_at','sent_at','resent_count'))
union all select 'role_invites_pending_unique',
  to_regclass('public.role_invites_pending_email_idx') is not null
union all select 'availability_confirmed_column',
  exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'provider_onboarding'
      and column_name = 'availability_confirmed_at')
union all select 'no_candidate_with_provider_profile',
  not exists (select 1 from public.profiles p
    join public.provider_profiles pp on pp.user_id = p.id
    where p.role = 'candidate');
