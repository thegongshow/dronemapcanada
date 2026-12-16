-- Review photos + candidate display name (2026-12-15). Run once in
-- Supabase SQL editor. Safe to re-run. The API creates the public
-- "review-photos" bucket on first upload if this has not run yet;
-- the photo_url column below is required for photos to save.
-- Public display is first name + last initial, enforced server-side
-- in api/_reviews.js (full candidate_name stays in the row for admin).

alter table public.reviews
  add column if not exists photo_url text,
  add column if not exists candidate_name text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('review-photos', 'review-photos', true, 3000000,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = true, file_size_limit = 3000000,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

notify pgrst, 'reload schema';
