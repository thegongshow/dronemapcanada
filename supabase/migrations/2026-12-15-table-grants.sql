-- Fix: RLS policies existed but no table GRANTs, so PostgREST returned
-- 42501 "permission denied" for anon/authenticated on every table.
-- Symptom: profile fetch failed silently, role defaulted to candidate,
-- platform_admin was never recognized in the app.
-- RLS still restricts rows; these grants only allow the API roles to
-- attempt the operations the policies describe.

grant select on public.provinces, public.provider_profiles,
  public.services, public.reviews to anon;

grant select on public.profiles, public.provinces,
  public.provider_profiles, public.provider_payout_accounts,
  public.services, public.bookings, public.payouts,
  public.reviews to authenticated;

grant update on public.profiles to authenticated;
grant insert, update, delete on public.provinces to authenticated;
grant insert, update, delete on public.provider_profiles to authenticated;
grant insert, update, delete on public.services to authenticated;
grant insert, update, delete on public.reviews to authenticated;
-- bookings/payouts: no direct client writes (service role only).

grant all on all tables in schema public to service_role;
grant execute on function public.is_platform_admin() to anon, authenticated;
grant execute on function public.my_province_admin_code() to anon, authenticated;

notify pgrst, 'reload schema';
