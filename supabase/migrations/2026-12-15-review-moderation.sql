-- Drone Map Canada — review moderation migration
-- Run once in Supabase SQL editor (project dronemapcanada), after schema.sql.
--
-- Customer reviews are screened in the back end: new reviews start as
-- 'pending', only 'approved' reviews are public and count toward ratings,
-- and 'rejected' reviews stay hidden. The platform admin approves, rejects
-- or edits reviews; province admins can view their province's reviews.

-- Add moderation columns. Reviews that already existed were public before
-- moderation, so they are grandfathered as approved (only on first run).
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'reviews'
      and column_name = 'status'
  ) then
    alter table public.reviews
      add column status text not null default 'pending'
        check (status in ('pending', 'approved', 'rejected'));
    update public.reviews set status = 'approved';
  end if;
end $$;

alter table public.reviews
  add column if not exists province text,
  add column if not exists moderated_by uuid references public.profiles (id) on delete set null,
  add column if not exists moderated_at timestamptz;

alter table public.reviews
  alter column status set default 'pending';

-- Backfill province from the booking (fallback: provider profile).
update public.reviews r
   set province = coalesce(
         (select b.province from public.bookings b where b.id = r.booking_id),
         (select p.province from public.provider_profiles p where p.id = r.provider_id))
 where r.province is null;

create index if not exists reviews_status_idx on public.reviews (status);
create index if not exists reviews_province_idx on public.reviews (province);
create index if not exists reviews_provider_status_idx
  on public.reviews (provider_id, status);

-- Rating aggregates count approved reviews only.
create or replace function public.refresh_rating_aggregates()
returns trigger language plpgsql security definer set search_path = public as $$
declare pid uuid := coalesce(new.provider_id, old.provider_id);
        sid uuid := coalesce(new.service_id, old.service_id);
begin
  if pid is not null then
    update public.provider_profiles set
      rating = coalesce((select round(avg(rating)::numeric,1) from public.reviews
                          where provider_id = pid and status = 'approved'),0),
      review_count = (select count(*) from public.reviews
                       where provider_id = pid and status = 'approved')
    where id = pid;
  end if;
  if sid is not null then
    update public.services set
      rating = coalesce((select round(avg(rating)::numeric,1) from public.reviews
                          where service_id = sid and status = 'approved'),0),
      review_count = (select count(*) from public.reviews
                       where service_id = sid and status = 'approved')
    where id = sid;
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists reviews_aggregate on public.reviews;
create trigger reviews_aggregate after insert or update or delete on public.reviews
  for each row execute function public.refresh_rating_aggregates();

-- Recompute all aggregates now that pending/rejected no longer count.
update public.provider_profiles p set
  rating = coalesce((select round(avg(rating)::numeric,1) from public.reviews r
                      where r.provider_id = p.id and r.status = 'approved'),0),
  review_count = (select count(*) from public.reviews r
                   where r.provider_id = p.id and r.status = 'approved');
update public.services s set
  rating = coalesce((select round(avg(rating)::numeric,1) from public.reviews r
                      where r.service_id = s.id and r.status = 'approved'),0),
  review_count = (select count(*) from public.reviews r
                   where r.service_id = s.id and r.status = 'approved');

-- RLS: approved reviews are public; candidates see their own; province
-- admins see their province's reviews; platform admin sees all.
-- Candidates may only insert a pending review for their own completed
-- booking. Only the platform admin may moderate (update), so a provider
-- can never approve a review of themselves.
alter table public.reviews enable row level security;

drop policy if exists reviews_select on public.reviews;
create policy reviews_select on public.reviews for select using (
  status = 'approved'
  or candidate_id = auth.uid()
  or province = public.my_province_admin_code()
  or public.is_platform_admin()
);
drop policy if exists reviews_insert on public.reviews;
create policy reviews_insert on public.reviews for insert with check (
  candidate_id = auth.uid()
  and status = 'pending'
  and moderated_by is null
  and moderated_at is null
  and exists (select 1 from public.bookings b
              where b.id = booking_id and b.candidate_id = auth.uid()
                and b.status = 'completed')
);
drop policy if exists reviews_update on public.reviews;
create policy reviews_update on public.reviews for update
  using (public.is_platform_admin())
  with check (public.is_platform_admin());
drop policy if exists reviews_delete on public.reviews;
create policy reviews_delete on public.reviews for delete
  using (candidate_id = auth.uid() or public.is_platform_admin());
