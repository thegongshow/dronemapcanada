-- DO NOT RUN YET. Prepared 2026-12-20. The browser still accesses
-- Supabase directly (provider_profiles/services/profiles/reviews/
-- bookings/payouts in index.html); running this now breaks live pages.
-- Sequence: (1) run the read-only audit below and record results,
-- (2) migrate direct client access behind scoped API actions,
-- (3) run this file in staging and pass the role test matrix in
-- PRE_ADVERTISING_HARDENING.md, (4) only then run in production.
--
-- READ-ONLY AUDIT (safe to run anytime, separately):
--   select grantee, table_name, privilege_type
--   from information_schema.role_table_grants
--   where table_schema='public' and grantee in ('anon','authenticated')
--   order by table_name, grantee, privilege_type;
--   select tablename, rowsecurity from pg_tables
--   where schemaname='public' order by tablename;
--   select tablename, policyname, roles, cmd from pg_policies
--   where schemaname='public' order by tablename, policyname;
begin;
-- Revoke direct client access on every private/scoped table, including
-- tables added since the 2026-12-16 draft. Public catalogue, reviews,
-- pilots, locations and bookings are served by service-role API
-- projections with explicit safe-column shaping.
do $$
declare t text;
begin
  foreach t in array array[
    'provider_profiles','provinces','services','reviews','bookings',
    'payouts','service_records','profiles','role_invites',
    'provider_payout_accounts','provider_schools','flight_schools',
    'admin_audit_log','conversations','conversation_participants',
    'messages','message_blocks','message_reports','notifications',
    'pilot_profiles','pilot_services','pilot_inquiries',
    'provider_locations']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('revoke all on public.%I from anon, authenticated', t);
      execute format('alter table public.%I enable row level security', t);
      execute format('grant all on public.%I to service_role', t);
    end if;
  end loop;
end $$;
-- Safe public columns only (no tax/invited/cert/school/admin identity).
grant select (id, display_name, city, province, lat, lng, bio,
  years_experience, verified, suspended, rating, review_count, avatar_url,
  credentials, languages, service_area, availability, pilot_certificate,
  roc_a_examiner, charge_taxes, tax_rates, created_at)
  on public.provider_profiles to anon, authenticated;
grant select (code, name) on public.provinces to anon, authenticated;
grant select (id, provider_id, provider_name, title, description, includes,
  service_type, offering_key, price_cents, price_unit, duration_min,
  province, city, lat, lng, image_url, tags, is_active, sort_order,
  rating, review_count, bookings_count, created_at)
  on public.services to anon, authenticated;
notify pgrst, 'reload schema';
select 'provider_tax_private' as check_name,
  not has_column_privilege('anon','public.provider_profiles','tax_number','select') as ok
union all select 'cert_private',
  not has_column_privilege('authenticated','public.provider_profiles','pilot_certificate_number','select')
union all select 'province_admin_private',
  not has_column_privilege('anon','public.provinces','admin_email','select')
union all select 'bookings_no_direct_select',
  not has_table_privilege('authenticated','public.bookings','select')
union all select 'payouts_no_direct_select',
  not has_table_privilege('authenticated','public.payouts','select')
union all select 'messages_no_direct_select',
  not has_table_privilege('authenticated','public.messages','select');
commit;
