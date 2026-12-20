-- STAGED / DO NOT RUN until Build 2026-12-20cd (or later) is deployed
-- and the role matrix in PRE_ADVERTISING_HARDENING.md passes.
--
-- Build cd removes every direct browser table call from index.html:
-- the browser uses Supabase Auth only, while catalogue, bookings,
-- own profile/provider/services, admin provider actions, reviews,
-- messages, pilots, locations, rentals and referrals are served by
-- service-role API actions with explicit authorization/projections.
-- Therefore no anon/authenticated table grants are needed at all.
--
-- Run order:
--   1. Deploy Build cd and confirm the map attribution marker.
--   2. Smoke-test signed-out catalogue, candidate, provider,
--      BC desk, Ontario desk, another province desk, platform admin.
--   3. Run the read-only audit at the bottom separately and save it.
--   4. Run this file in staging if available, repeat the matrix.
--   5. Run in production during a quiet window; repeat the matrix.
-- Rollback is intentionally not automatic: re-granting broad table
-- access would reopen the privacy hole. Fix forward through the API.

begin;

-- Every public table is private to the service role. This is dynamic
-- so tables added after earlier drafts cannot be missed. Auth schema
-- tables and storage policies are separate and are not touched here.
do $$
declare r record;
begin
  for r in
    select tablename
    from pg_tables
    where schemaname = 'public'
  loop
    execute format('revoke all on public.%I from anon, authenticated', r.tablename);
    execute format('alter table public.%I enable row level security', r.tablename);
    execute format('grant all on public.%I to service_role', r.tablename);
  end loop;

  for r in
    select sequence_name
    from information_schema.sequences
    where sequence_schema = 'public'
  loop
    execute format('revoke all on sequence public.%I from anon, authenticated',
      r.sequence_name);
    execute format('grant all on sequence public.%I to service_role',
      r.sequence_name);
  end loop;
end $$;

-- Browser code makes no RPC calls. Remove direct function execution
-- from client roles while leaving service-role/server execution intact.
-- Extension-owned functions are excluded.
do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and not exists (
        select 1 from pg_depend d
        where d.objid = p.oid and d.deptype = 'e'
      )
  loop
    execute format('revoke execute on function %s from public, anon, authenticated',
      r.signature);
    execute format('grant execute on function %s to service_role', r.signature);
  end loop;
end $$;

notify pgrst, 'reload schema';

select 'provider_profiles_no_client_select' as check_name,
  not has_table_privilege('anon', 'public.provider_profiles', 'select')
  and not has_table_privilege('authenticated', 'public.provider_profiles', 'select') as ok
union all select 'profiles_no_client_select',
  not has_table_privilege('authenticated', 'public.profiles', 'select')
union all select 'services_no_client_write',
  not has_table_privilege('authenticated', 'public.services', 'update')
  and not has_table_privilege('authenticated', 'public.services', 'insert')
  and not has_table_privilege('authenticated', 'public.services', 'delete')
union all select 'bookings_no_client_select',
  not has_table_privilege('authenticated', 'public.bookings', 'select')
union all select 'payouts_no_client_select',
  not has_table_privilege('authenticated', 'public.payouts', 'select')
union all select 'reviews_no_client_write',
  not has_table_privilege('authenticated', 'public.reviews', 'update')
union all select 'messages_no_client_select',
  not has_table_privilege('authenticated', 'public.messages', 'select')
union all select 'service_role_provider_access',
  has_table_privilege('service_role', 'public.provider_profiles', 'select')
  and has_table_privilege('service_role', 'public.provider_profiles', 'update');

commit;

-- READ-ONLY AUDIT (run separately before/after; not part of the change):
-- select grantee, table_name, privilege_type
-- from information_schema.role_table_grants
-- where table_schema='public' and grantee in ('anon','authenticated')
-- order by table_name, grantee, privilege_type;
-- select tablename, rowsecurity from pg_tables
-- where schemaname='public' order by tablename;
-- select tablename, policyname, roles, cmd from pg_policies
-- where schemaname='public' order by tablename, policyname;
