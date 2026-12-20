-- Drone Map Canada — messaging/notifications load fix (2026-12-20).
-- Idempotent. The bell failed with "Messages couldn't load"
-- because re-inserting derived notifications violated the
-- (user_id, dedupe_key) unique constraint; the code now sends
-- on_conflict=user_id,dedupe_key, and this migration guarantees
-- the matching unique indexes + service_role grants exist even
-- if a legacy table was kept in place by the V3 rename logic.

-- Dedupe notifications, keeping the earliest (read state wins).
delete from public.notifications a
 using public.notifications b
 where a.user_id = b.user_id and a.dedupe_key = b.dedupe_key
   and (a.created_at, a.id) > (b.created_at, b.id);

create unique index if not exists notifications_user_dedupe_uq
  on public.notifications (user_id, dedupe_key);
create unique index if not exists message_participants_conv_user_uq
  on public.message_participants (conversation_id, user_id);
create unique index if not exists message_blocks_pair_uq
  on public.message_blocks (blocker_id, blocked_id);

alter table public.message_conversations enable row level security;
alter table public.message_participants enable row level security;
alter table public.messages enable row level security;
alter table public.message_blocks enable row level security;
alter table public.message_reports enable row level security;
alter table public.notifications enable row level security;
revoke all on public.message_conversations, public.message_participants,
  public.messages, public.message_blocks, public.message_reports,
  public.notifications from anon, authenticated;
grant all on public.message_conversations, public.message_participants,
  public.messages, public.message_blocks, public.message_reports,
  public.notifications to service_role;

notify pgrst, 'reload schema';

select 'notifications_dedupe_unique' as check_name,
  exists (select 1 from pg_indexes where schemaname = 'public'
    and indexname = 'notifications_user_dedupe_uq') as ok
union all select 'participants_unique',
  exists (select 1 from pg_indexes where schemaname = 'public'
    and indexname = 'message_participants_conv_user_uq')
union all select 'blocks_unique',
  exists (select 1 from pg_indexes where schemaname = 'public'
    and indexname = 'message_blocks_pair_uq')
union all select 'no_duplicate_notifications',
  not exists (select 1 from public.notifications
               group by user_id, dedupe_key having count(*) > 1)
union all select 'notifications_service_role_grant',
  has_table_privilege('service_role', 'public.notifications', 'insert')
union all select 'messages_service_role_grant',
  has_table_privilege('service_role', 'public.messages', 'insert');
