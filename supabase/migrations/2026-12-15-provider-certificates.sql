-- Provider pilot certificates (2026-12-15). Run once in Supabase SQL editor.
-- Safe to re-run. Certificate number + PDF path are private: never public,
-- never in the public catalogue. PDFs live in the PRIVATE storage bucket
-- "provider-certificates" (created by the API on first upload, or below);
-- admins/owners view via short-lived signed URLs from the API only.

alter table public.provider_profiles
  add column if not exists pilot_certificate_number text,
  add column if not exists pilot_certificate_path text,
  add column if not exists pilot_certificate_name text,
  add column if not exists pilot_certificate_uploaded_at timestamptz;

revoke select (pilot_certificate_number, pilot_certificate_path,
               pilot_certificate_name, pilot_certificate_uploaded_at)
  on public.provider_profiles from anon, authenticated;
revoke update (pilot_certificate_number, pilot_certificate_path,
               pilot_certificate_name, pilot_certificate_uploaded_at)
  on public.provider_profiles from anon, authenticated;
revoke insert (pilot_certificate_number, pilot_certificate_path,
               pilot_certificate_name, pilot_certificate_uploaded_at)
  on public.provider_profiles from anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('provider-certificates', 'provider-certificates', false, 3000000,
        array['application/pdf'])
on conflict (id) do update
  set public = false, file_size_limit = 3000000,
      allowed_mime_types = array['application/pdf'];
-- No storage.objects policies: only the service role (API) can read/write.

notify pgrst, 'reload schema';
