-- Provider profile photos: public storage bucket + avatar_url column.
-- The /api/provider-photo endpoint creates the bucket on first upload via
-- the service role, so running this is optional belt-and-braces (and adds
-- RLS policies if direct client uploads are ever enabled). Idempotent.

alter table public.provider_profiles
  add column if not exists avatar_url text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('provider-photos', 'provider-photos', true, 2500000,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = true,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Anyone can view profile photos (public bucket).
drop policy if exists "provider photos public read" on storage.objects;
create policy "provider photos public read"
  on storage.objects for select
  using (bucket_id = 'provider-photos');

-- A signed-in provider may write only inside their own provider-id folder.
-- (The API uploads with the service role, which bypasses RLS; this covers
-- any future direct-from-browser upload.)
drop policy if exists "provider photos own folder write" on storage.objects;
create policy "provider photos own folder write"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'provider-photos'
    and exists (
      select 1 from public.provider_profiles pp
      where pp.user_id = auth.uid()
        and pp.id::text = (storage.foldername(name))[1]
    )
  );

drop policy if exists "provider photos own folder update" on storage.objects;
create policy "provider photos own folder update"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'provider-photos'
    and exists (
      select 1 from public.provider_profiles pp
      where pp.user_id = auth.uid()
        and pp.id::text = (storage.foldername(name))[1]
    )
  );

drop policy if exists "provider photos own folder delete" on storage.objects;
create policy "provider photos own folder delete"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'provider-photos'
    and exists (
      select 1 from public.provider_profiles pp
      where pp.user_id = auth.uid()
        and pp.id::text = (storage.foldername(name))[1]
    )
  );

notify pgrst, 'reload schema';
