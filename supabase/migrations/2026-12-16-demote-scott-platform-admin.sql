-- Scott Stren (sstren@gmail.com) must be provider + Ontario desk viewer
-- only -- never platform admin. Ontario desk identity stays
-- on@dronemapcanada.ca; its Stripe/forwarding are untouched.
delete from public.role_invites
 where lower(email) = 'sstren@gmail.com' and role = 'platform_admin';

update public.profiles p
   set role = case when exists (
         select 1 from public.provider_profiles pp where pp.user_id = p.id)
       then 'provider' else 'candidate' end,
       province_admin_code = 'ON'
 where lower(p.email) = 'sstren@gmail.com';

select 'scott_provider_on_desk_only' as check_name,
       (role = 'provider' and province_admin_code = 'ON') as ok
  from public.profiles where lower(email) = 'sstren@gmail.com'
union all
select 'ontario_desk_is_on_at',
       (admin_email = 'on@dronemapcanada.ca')
  from public.provinces where code = 'ON'
union all
select 'no_scott_platform_invite',
       not exists (select 1 from public.role_invites
                    where lower(email) = 'sstren@gmail.com'
                      and role = 'platform_admin');
