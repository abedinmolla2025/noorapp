-- Daily Content: preserve superseded hadith refs across same-day replacement.
--
-- BUG (2026-12-08): Sahih al-Bukhari 6530 was published 2026-12-07 01:10 IST,
-- then replaced the same afternoon by Bukhari 5624 via owner SQL (row flipped
-- published -> failed, delivery rows deleted) + repair-in-place. The repair
-- overwrote the row's hadith_ref (6530 -> 5624) and cleared published_at, so
-- NO record remained that 6530 was ever published and pushed. Every
-- "already published" exclusion (recommend 30-day, planDay cycle, gate V7)
-- is computed from daily_content_publications WHERE status='published', so
-- 6530 looked never-published and was selected AGAIN for 2026-12-08
-- (published 08:27 IST, push 9/9).
--
-- FIX: the edge function's repair path (ensurePlannedRow) records a
-- previously-published hadith_ref here before overwriting it. planDay,
-- recommend-daily-content and gate V7 consult this list for 14 days, so a
-- replaced hadith can never be re-picked the next day.
--
-- Additive only: a new nullable-by-default JSONB column. No existing data
-- is modified. Rows repaired before this migration keep an empty list
-- (the 2026-12-07 6530 record is unrecoverable from the DB — it is
-- preserved in memory/2026-12-07.md and the execution log instead).
alter table public.daily_content_publications
  add column if not exists superseded_hadith_refs jsonb not null default '[]'::jsonb;

comment on column public.daily_content_publications.superseded_hadith_refs is
  'Hadith refs this date-row once published and pushed, later replaced by a same-day replacement (repair-in-place). Populated by the daily-content edge function repair path only; never written by owner SQL. Excluded from selection for 14 days.';
