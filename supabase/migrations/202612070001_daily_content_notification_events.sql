-- Daily Content push-notification engagement events (Push Notification
-- Engine, Phase B, 2026-12-07).
--
-- REHEARSAL FIRST. Do NOT apply to production without a separate explicit
-- owner approval (see the Daily Content Master Mission). This file is
-- local; no production database is touched by writing it.
--
-- What this adds:
--  * Table `public.daily_content_notification_events` — one row per
--    notification interaction, written by the Edge Function only
--    (service role). Event types: click (notification clicked),
--    dismiss (notification dismissed), open (the Hadith Detail Page
--    was opened from a push deep link), read (the page stayed open
--    long enough to count as read). `device_id` is nullable: the
--    service worker cannot read localStorage, so it is mirrored into
--    IndexedDB best-effort and may be absent; a null device_id still
--    counts as one anonymous interaction.
--  * RLS is enabled and NO public INSERT policy is created — the
--    anon key cannot write this table directly. Only the service-role
--    key (the Edge Function's `record_notification_event` action)
--    inserts. No public read policy either; reporting reads through
--    the service role.
--  * View `public.daily_content_notification_stats` — one row per
--    publication with delivered (deliveries in status 'sent'),
--    clicks / opens / reads / dismisses, and ctr_pct = unique
--    clicks / delivered * 100 (NULL when nothing was delivered).
--    "Unique clicks" counts distinct device_id; a null device_id
--    counts as its own unique click (keyed by the event row id).
--    Where data is missing, CTR is NULL — report "not measured",
--    never invent a number.
--
-- Dedupe (enforced in the Edge Function, not here): one row per
-- (publication_id, device_id, event_type) per minute. The function
-- checks for a recent identical row before inserting, so a double
-- beacon from the same click does not inflate counts.
--
-- Rollback (owner SQL, either project):
--   DROP VIEW IF EXISTS public.daily_content_notification_stats;
--   DROP TABLE IF EXISTS public.daily_content_notification_events;
--
-- Verification queries (run after applying, read-only):
--   SELECT column_name, data_type
--   FROM information_schema.columns
--   WHERE table_schema = 'public'
--     AND table_name = 'daily_content_notification_events'
--   ORDER BY ordinal_position;
--   SELECT schemaname, viewname FROM pg_views
--   WHERE schemaname = 'public'
--     AND viewname = 'daily_content_notification_stats';

create table if not exists public.daily_content_notification_events (
  id              uuid primary key default gen_random_uuid(),
  publication_id  uuid not null references public.daily_content_publications(id) on delete cascade,
  device_id       text,
  event_type      text not null check (event_type in ('click', 'dismiss', 'open', 'read')),
  deep_link       text,
  created_at      timestamptz not null default now()
);

create index if not exists idx_daily_notif_events_pub_type
  on public.daily_content_notification_events (publication_id, event_type);

create index if not exists idx_daily_notif_events_pub_device_type
  on public.daily_content_notification_events (publication_id, device_id, event_type);

alter table public.daily_content_notification_events enable row level security;

-- No policy is created on purpose: with RLS enabled and no policies,
-- the anon/authenticated roles have no access at all, and the
-- service-role key (which bypasses RLS) is the only writer. The
-- `record_notification_event` Edge Function action is the single
-- entry point, and it validates the input before inserting.

create or replace view public.daily_content_notification_stats as
select
  p.id as publication_id,
  p.kolkata_date,
  (select count(*)
     from public.daily_content_deliveries d
    where d.publication_id = p.id
      and d.status = 'sent') as delivered,
  (select count(distinct coalesce(e.device_id, 'anon:' || e.id::text))
     from public.daily_content_notification_events e
    where e.publication_id = p.id
      and e.event_type = 'click') as clicks,
  (select count(*)
     from public.daily_content_notification_events e
    where e.publication_id = p.id
      and e.event_type = 'open') as opens,
  (select count(*)
     from public.daily_content_notification_events e
    where e.publication_id = p.id
      and e.event_type = 'read') as reads,
  (select count(*)
     from public.daily_content_notification_events e
    where e.publication_id = p.id
      and e.event_type = 'dismiss') as dismisses,
  case
    when (select count(*)
            from public.daily_content_deliveries d
           where d.publication_id = p.id
             and d.status = 'sent') > 0
    then round(
      100.0
      * (select count(distinct coalesce(e.device_id, 'anon:' || e.id::text))
           from public.daily_content_notification_events e
          where e.publication_id = p.id
            and e.event_type = 'click')
      / (select count(*)
           from public.daily_content_deliveries d
          where d.publication_id = p.id
            and d.status = 'sent'),
      1)
    else null
  end as ctr_pct
from public.daily_content_publications p;
