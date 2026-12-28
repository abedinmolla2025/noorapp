# Phase B — Secure dispatch & idempotency design (rehearsal)

Status: B1 implemented (worker), B2 design implemented in worker +
workflow. No production dispatch path exists. Documented BEFORE any
sensitive integration, per Phase B §2.

## Source of truth

`public.daily_content_jobs` (rehearsal project `cazdbxxffvdnsdatjsrx`)
is the only authority. A GitHub Actions run is an executor, never an
identity. Three identities must agree before any pipeline step runs:

1. Queue row: `id`, `kolkata_date` (UNIQUE), `idempotency_key`
   (`daily:<kolkata_date>`, UNIQUE) — created by `enqueue_daily_job`.
2. Lease: `claim_daily_job` (FOR UPDATE SKIP LOCKED) sets
   `status='planning'`, `lease_owner`, `lease_expires_at`,
   `attempts += 1`. Only the lease owner may transition the row;
   every worker UPDATE is guarded by `WHERE lease_owner = :worker`.
3. Publication: the edge function's own dedupe (`planned`/`deduped`)
   on `daily_content_publications.kolkata_date`. The worker never
   writes that table directly.

## Dispatch path (rehearsal)

```
pg_cron / watchdog (rehearsal DB)
  -> enqueue_daily_job(date, source)          [idempotent: 1 row/date]
  -> pg_net.http_post -> GitHub dispatch API   [B6/B2: authenticated]
       OR manual workflow_dispatch (B1 today)
  -> queue-worker.mjs
       1. assert rehearsal identity (Management API) — fail closed
       2. claim_daily_job(worker, 15, 1)        [SKIP LOCKED]
       3. verify job.kolkata_date == today (Asia/Kolkata)
       4. plan_only (existing edge action)      [deduped-safe]
       5. dispatch EXISTING poster workflow     [renders+publishes]
```

## Authentication

- Worker → Supabase Management API: `SUPABASE_ACCESS_TOKEN`
  (repository secret, name only; masked, never logged).
- Worker → edge function: `REHEARSAL_CRON_SECRET` (Bearer; same
  pattern as `phase-e-plan-only-rehearsal.yml`).
- Worker → GitHub dispatch API: `GITHUB_TOKEN` with
  `permissions: actions: write` on THIS workflow only. The token is
  job-scoped and expires with the run; no PAT is stored.
- pg_net → GitHub (future B6): HTTPS dispatch with a dedicated
  fine-grained credential stored ONLY in Vault (name referenced,
  value never in SQL text — proven pattern from Phase A.1 Vault
  check). Until that credential is owner-approved, pg_net dispatch
  stays a dry-run (`net.http_post` to the rehearsal function with
  `dry_run`), exactly as proven in Phase A.1 item 12. **No
  unauthenticated dispatch endpoint is created.**

## Idempotency under duplicate dispatch

| Duplicate scenario | Guard |
|---|---|
| Two pg_cron enqueues same date | UNIQUE(kolkata_date) + ON CONFLICT DO NOTHING → 1 row |
| Two workers claim same job | FOR UPDATE SKIP LOCKED → exactly 1 winner (Phase A.1 Item 7 proof) |
| Same dispatch delivered twice | Second claim returns 0 rows (row leased/planning) → worker no-ops |
| plan_only called twice | Edge dedupe → `{deduped:true}`; worker proceeds to poster only on planned/deduped |
| Poster dispatched twice | Poster workflow pre-check skips already-passed/quarantined rows; `set_poster` refuses overwrite |
| Publish called twice | Edge `publish_planned` returns `{deduped:true}` on published row |

## Uncertain dispatch outcomes

A dispatch response is never trusted blindly:

- GitHub dispatch API returns 204 with no run id. The worker treats
  "dispatched" as *requested*, records `status='rendering'` with the
  lease still held, and relies on (a) the poster workflow's own
  verification reads and (b) B4 monitoring (stale `rendering` past
  lease expiry → watchdog reclaim → retry). It never marks
  `published` itself.
- pg_net timeouts: the queue row remains the truth; a re-dispatch
  re-claims or no-ops per the table above. No state is inferred
  from HTTP timeouts.

## Secret handling

Names only in files/logs: `SUPABASE_ACCESS_TOKEN`,
`REHEARSAL_CRON_SECRET`, `GITHUB_TOKEN` (Actions-provided).
`::add-mask::` applied immediately. Least privilege: rehearsal
project only; production secrets are never referenced (asserted by
offline test `test-queue-worker.mjs`).

## Explicitly NOT in B1/B2

- No pg_net → GitHub live dispatch (needs owner-approved credential
  design; B6).
- No production scheduler changes; existing GH schedules untouched.
- No Facebook calls (edge `facebook_publish` action is never sent).

## B2 implementation status (2026-12-28, commit after `2e82088`)

Implemented in `scripts/phase-b/dispatch.mjs` (dispatcher library +
CLI, dry-run by default; `--execute` required for a live dispatch):

1. Strict request validation — UUID jobId, real-calendar
   `YYYY-MM-DD` Kolkata date, `idempotency_key == daily:<date>`.
   Invalid input fails closed with ZERO network calls.
2. Rehearsal identity verification via Management API before any
   SQL; a production ref or any other ref aborts explicitly.
3. Queue-first eligibility (`evaluateEligibility`): pending/failed
   with attempts left → eligible; planning/planned/rendering/
   publishing/published → `duplicate-skip` (no dispatch sent);
   quarantined/dead_letter/attempts-exhausted → refused.
4. Authenticated dispatch (job-scoped `GITHUB_TOKEN`); 401/403 →
   `auth-failed`, never retried.
5. Uncertain-response handling: timeout/5xx → verify via the
   workflow run list; never blind-retried. Outcomes:
   `verified-claimed`, `uncertain-dispatch`, `worker-not-started`,
   `worker-finished-no-claim`, `claim-not-verified`.
6. Worker-claim verification by queue readback:
   `lease_owner == phase-b-worker-<run_id>` and `id == jobId`.
   HTTP 204 alone is never proof of execution.
7. Targeted binding: dispatcher sends `expected_job_id` /
   `expected_kolkata_date`; the worker fails closed (releases lease,
   processes nothing) on any mismatch.
8. Secret redaction in dispatcher results/logs and in every worker
   log line.

Verified by `scripts/phase-b/test-dispatch.mjs` (36 mocked checks,
no network). Managed-rehearsal live dispatch remains NOT VERIFIED
pending separate owner approval; pg_net → GitHub stays deferred
to B6.
