-- Drone Map Canada — complete invite history + no duplicates
-- (2026-12-20). Idempotent: safe to run once or re-run.
--
-- 1. Normalizes invite emails and merges any duplicate pending
--    invites for the same email into the earliest record,
--    retaining total resend count and latest expiry (history is
--    kept, never deleted outright).
-- 2. Backfills role_invites from every older source so everyone
--    ever invited shows in Admin -> Invites & referrals:
--    activity-log invites, manually added reviewer profiles
--    awaiting claim (invited_email), and province-desk
--    reservations with no account yet. People who already joined
--    are backfilled as claimed at their account creation date.
-- 3. Guarantees one pending invite per email (unique index) so
--    duplicate invites to the same email cannot be created.

update public.role_invites
   set email = lower(trim(email))
 where email <> lower(trim(email));

-- Merge duplicate pending rows into the earliest one.
update public.role_invites keep
   set resent_count = keep.resent_count + dup.total_resent,
       expires_at = greatest(keep.expires_at, dup.latest_expiry),
       display_name = coalesce(keep.display_name, dup.display_name),
       company_name = coalesce(keep.company_name, dup.company_name),
       provider_id = coalesce(keep.provider_id, dup.provider_id),
       invited_by = coalesce(keep.invited_by, dup.invited_by)
  from (
    select lower(email) as email,
           min(created_at) as first_at,
           sum(resent_count) as total_resent,
           max(expires_at) as latest_expiry,
           (array_agg(display_name order by created_at)
              filter (where display_name is not null))[1] as display_name,
           (array_agg(company_name order by created_at)
              filter (where company_name is not null))[1] as company_name,
           (array_agg(provider_id order by created_at)
              filter (where provider_id is not null))[1] as provider_id,
           (array_agg(invited_by order by created_at)
              filter (where invited_by is not null))[1] as invited_by
      from public.role_invites
     where claimed_at is null
     group by lower(email)
    having count(*) > 1
  ) dup
 where keep.claimed_at is null
   and lower(keep.email) = dup.email
   and keep.created_at = dup.first_at;

delete from public.role_invites a
 using public.role_invites b
 where a.claimed_at is null and b.claimed_at is null
   and lower(a.email) = lower(b.email)
   and (a.created_at, a.id) > (b.created_at, b.id);

-- Backfill from the activity log (invites sent before invite
-- records existed, plus referral/manual-add invites).
insert into public.role_invites
  (email, role, province, display_name, invited_by, claimed_by,
   claimed_at, expires_at, sent_at, created_at)
select distinct on (lower(a.target), inv.role)
       lower(a.target), inv.role, a.province,
       nullif(split_part(split_part(coalesce(a.details,''),' / ',1),',',1),''),
       case when exists (select 1 from public.profiles p
                          where p.id = a.actor_user_id)
            then a.actor_user_id end,
       acct.id, acct.created_at,
       a.created_at + interval '30 days', a.created_at, a.created_at
  from public.admin_audit_log a
  cross join lateral (select case
      when a.action like 'invite_%'
        then replace(a.action, 'invite_', '')
      when a.action = 'grant_desk_viewer' then 'province_admin'
      else 'provider' end as role) inv
  left join public.profiles acct
    on lower(acct.email) = lower(a.target)
 where a.target like '%@%'
   and (a.action in ('invite_candidate','invite_provider',
         'invite_province_admin','invite_platform_admin',
         'referral_invite_provider','admin_add_provider',
         'grant_desk_viewer'))
   and inv.role in ('candidate','provider','province_admin',
                    'platform_admin')
   and not exists (select 1 from public.role_invites r
                    where lower(r.email) = lower(a.target)
                      and r.role = inv.role)
   -- never create a second pending row for an email
   and not (acct.id is null and exists
     (select 1 from public.role_invites r
       where lower(r.email) = lower(a.target)
         and r.claimed_at is null))
 order by lower(a.target), inv.role, a.created_at;

-- Backfill manually added reviewer profiles awaiting claim.
insert into public.role_invites
  (email, role, province, display_name, provider_id,
   expires_at, sent_at, created_at)
select lower(pp.invited_email), 'provider', pp.province,
       pp.display_name, pp.id,
       pp.created_at + interval '30 days', pp.created_at, pp.created_at
  from public.provider_profiles pp
 where pp.user_id is null and pp.invited_email like '%@%'
   and not exists (select 1 from public.role_invites r
                    where lower(r.email) = lower(pp.invited_email));

-- Backfill province-desk reservations with no account yet.
insert into public.role_invites
  (email, role, province, display_name, expires_at, sent_at)
select lower(pr.admin_email), 'province_admin', pr.code,
       pr.admin_name, now() + interval '30 days', now()
  from public.provinces pr
 where pr.admin_email like '%@%'
   and not exists (select 1 from public.profiles p
                    where lower(p.email) = lower(pr.admin_email))
   and not exists (select 1 from public.role_invites r
                    where lower(r.email) = lower(pr.admin_email));

create unique index if not exists role_invites_pending_email_idx
  on public.role_invites (lower(email)) where claimed_at is null;
create index if not exists role_invites_email_role_province_idx
  on public.role_invites (lower(email), role, province);

alter table public.role_invites enable row level security;
revoke all on public.role_invites from anon, authenticated;
grant all on public.role_invites to service_role;

select 'no_duplicate_pending_invites' as check_name,
  not exists (select 1 from public.role_invites
               where claimed_at is null
               group by lower(email) having count(*) > 1) as ok
union all select 'pending_unique_index',
  exists (select 1 from pg_indexes
           where indexname = 'role_invites_pending_email_idx')
union all select 'emails_normalized',
  not exists (select 1 from public.role_invites
               where email <> lower(trim(email)))
union all select 'audit_invites_backfilled',
  not exists (
    select 1 from public.admin_audit_log a
     where a.target like '%@%'
       and a.action in ('invite_candidate','invite_provider',
         'invite_province_admin','invite_platform_admin',
         'referral_invite_provider','admin_add_provider')
       and not exists (select 1 from public.role_invites r
                        where lower(r.email) = lower(a.target)))
union all select 'manual_profiles_backfilled',
  not exists (
    select 1 from public.provider_profiles pp
     where pp.user_id is null and pp.invited_email like '%@%'
       and not exists (select 1 from public.role_invites r
                        where lower(r.email) = lower(pp.invited_email)))
union all select 'service_role_grant',
  has_table_privilege('service_role', 'public.role_invites', 'insert');
