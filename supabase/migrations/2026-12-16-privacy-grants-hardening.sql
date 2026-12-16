-- DO NOT RUN YET: frontend still has direct Supabase reads/writes;
-- migrate those to API first, test in staging, then run once. Revokes direct client table access;
-- app reads private/scoped data through service-role API endpoints.
-- Public catalogue/reviews are served by API projections.
begin;
revoke all on public.provider_profiles, public.provinces, public.services,
  public.reviews, public.bookings, public.payouts, public.service_records
  from anon, authenticated;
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
-- bookings/payouts/service_records/reviews: no direct client grants.
-- Verify private columns are not readable:
select 'provider_tax_private' as check_name,
  not has_column_privilege('anon','public.provider_profiles','tax_number','select') as ok
union all select 'cert_private',
  not has_column_privilege('authenticated','public.provider_profiles','pilot_certificate_number','select')
union all select 'province_admin_private',
  not has_column_privilege('anon','public.provinces','admin_email','select')
union all select 'bookings_no_direct_select',
  not has_table_privilege('authenticated','public.bookings','select');
commit;
