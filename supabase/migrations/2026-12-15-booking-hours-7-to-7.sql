-- Booking hours 7:00 a.m.-7:00 p.m. (2026-12-15). Safe to re-run.
-- Preserves each provider's ticked days; only the hours change.
-- App code already enforces 7-7, so this just aligns stored data.

update public.provider_profiles
set availability = (
  select coalesce(jsonb_agg(
    jsonb_build_object('day', (x->>'day')::int,
                       'start', '09:00', 'end', '21:00')
    order by (x->>'day')::int), '[]'::jsonb)
  from jsonb_array_elements(availability) as x
  where (x->>'day') ~ '^[0-6]$'
)
where availability is not null
  and jsonb_typeof(availability) = 'array'
  and jsonb_array_length(availability) > 0;

notify pgrst, 'reload schema';
