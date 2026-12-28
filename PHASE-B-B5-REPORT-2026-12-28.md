# Phase B5 — Dual-Scheduler Safety Rehearsal (Report)

Date: 2026-12-28 · Scope: rehearsal-only development/testing · Baseline: `794804bf8186731d7c55b07acf8d7861cca9c960`

B5 model করে যাচাই করে যে migration-window overlap-এ **both schedulers** (GitHub existing path ও proposed Supabase `pg_cron` path) একই Kolkata date-এর জন্য fire করলেও exactly one logical queue job, exactly one claim winner, exactly one publication থাকে, এবং recovery/uncertain-outcome ক্ষেত্রে attempts/lease safeguards অক্ষত থাকে।

> **সীমাবদ্ধতা (স্পষ্ট):** এটি একটি **local simulator** (`scripts/phase-b/dual-scheduler.mjs`) — in-memory queue + publication ledger দিয়ে Phase A schema semantics (UNIQUE `kolkata_date`, UNIQUE `idempotency_key`, `ON CONFLICT DO NOTHING`, SKIP-LOCKED claim model, lease reclaim) model করা হয়েছে। কোনো network/DB call হয়নি, কোনো live managed rehearsal dispatch হয়নি। Queue uniqueness থেকে **exactly-once publication দাবি করা হয়নি** — publication proof এখানে simulated ledger readback পর্যন্তই; live managed publication record ও destination readback **NOT VERIFIED** (B5 §4 অনুযায়ী আলাদা isolated rehearsal publication approval লাগবে)।

## 1. Existing scheduler behavior (inspected, unchanged)

| Path | Trigger | Enqueue behavior |
|---|---|---|
| GitHub production | `phase-e-daily-cron-production.yml` — `schedule: 0 14 * * *` (14:00 UTC = 19:30 IST) + `workflow_dispatch` | সরাসরি production pipeline (queue নয়) |
| GitHub retry/heal | `phase-e-daily-retry-production.yml` — `schedule: */15 * * * *` + `workflow_dispatch` | heal/retry tick |
| Proposed Supabase (rehearsal model) | `pg_cron` → `enqueue_daily_job(date, 'pg_cron')`; watchdog catch-up `run_daily_watchdog` | `INSERT ... ON CONFLICT (kolkata_date) DO NOTHING`, `idempotency_key = daily:<date>` |

দুটি পথই একই `enqueue_daily_job` semantics-এ converge করে: প্রথম fire row তৈরি করে, দ্বিতীয় fire (যেকোনো source থেকে) no-op হয়ে **একই job ID** ফেরত দেয়। B5 simulator এই convergence-ই 12 scenario-তে প্রমাণ করে।

## 2. Architecture

![B5 dual-scheduler architecture](/home/ubuntu/noorapp-audit/scripts/phase-b/phase-b5-dual.png)

Diagram source: `scripts/phase-b/phase-b5-dual.d2` · Rendered PNG: `scripts/phase-b/phase-b5-dual.png`

Flow: GitHub scheduler / Supabase `pg_cron` → durable queue (UNIQUE date + idempotency key) → B2 dispatcher (eligibility, duplicate-skip, targeted binding) → B1–B3 worker (SKIP LOCKED claim, lease-guarded transitions, backoff/quarantine/dead-letter) → existing edge function (plan_only dedupe, poster pre-check, publish dedupe) → exactly one publication per Kolkata date। B4 monitor read-only snapshot নেয়। Production untouched — কোনো queue path production-এ পৌঁছায় না।

## 3. Scenario evidence (12/12 PASS — local model)

Evidence fields per scenario: trigger source, Kolkata date, enqueue result, job ID, idempotency key, dispatch result, worker run ID, claim result, publication identity, final DB state। সব scenario-তেই: একই logical job (`00000000-0000-4000-8000-000000000001`), idempotency key `daily:2026-12-30`, publications = 1।

| # | Scenario | Trigger source | Enqueue result | Claim result | Publication | Final state | PASS |
|---|---|---|---|---|---|---|---|
| 1 | GitHub-first | github_schedule then pg_cron | created=true, second_created=false | claimed by worker-G attempts=1 | pub-0001, dup deduped | planning | ✅ |
| 2 | Supabase-first | pg_cron then github_schedule | created=true, second_created=false | claimed by worker-S attempts=1 | pub-0001 | planning | ✅ |
| 3 | Simultaneous | both same tick | created_gh=true, created_pg=false | A=won, B=none (skip-locked) | pub-0001 | planning | ✅ |
| 4 | Repeated GitHub | github_schedule ×3 | created=true,false,false | claimed once | pub-0001 (dup deduped) | planning | ✅ |
| 5 | Repeated Supabase | pg_cron ×2 + watchdog | created=true,false,false | claimed once | pub-0001 | planning | ✅ |
| 6 | Scheduler timeout after other succeeds | GH ok + pg_cron timeout→retry | created=true, retry_created=false | claimed attempts=1 | pub-0001 | planning | ✅ |
| 7 | Delayed worker dispatch | both enqueued, dispatch delayed | watchdog_during_delay_created=false | claimed after delay | pub-0001 | planning | ✅ |
| 8 | Worker crash after claim | github_schedule | created=1 | crash_attempts=1, reclaimed=1, rescue_attempts=2 | pub-0001 | planning | ✅ |
| 9 | Watchdog missed-job recovery | watchdog catch-up, then late GH | watchdog_created=true, late_gh_created=false | claimed | pub-0001 | planning | ✅ |
| 10 | Both schedulers while leased | pg_cron + GH while leased | re_gh_created=false, re_pg_created=false | first=won, second=none; dispatcher eligibility=duplicate-skip | pub-0001 | planning | ✅ |
| 11 | Uncertain publication outcome | github_schedule | created=1 | claimed | readback=published, decision=already-published, retry_deduped=true | planning | ✅ |
| 12 | Recovery after failed attempt | pg_cron | created=1 | attempt1=1 → attempt2=2, history=1 | pub-0001, dup deduped | planning | ✅ |

Key invariants proven (model level):
- **Duplicate job prevention:** সব repeated/simultaneous fire-এ exactly one row; `sameJobBothTriggers=true`।
- **Atomic claim:** scenario 3 ও 10-এ দ্বিতীয় claim সবসময় `none` (SKIP LOCKED model)।
- **Publication dedupe:** ledger keyed by Kolkata date — repeat publish সবসময় `deduped`।
- **Uncertain outcome:** scenario 11-এ timeout-after-publish ক্ষেত্রে retry-এর **আগে** readback; verified published হলে `decideUncertainRetry` → `already-published`, retry deduped।
- **Recovery preserves safeguards:** scenario 8 (crash → lease reclaim → rescue) ও 12 (transient failure → backoff → re-claim)-এ attempts reset হয় না (1→2), execution_history অক্ষত।

## 4. PASS / FAIL / NOT VERIFIED matrix

| Item | Result | Evidence |
|---|---|---|
| Exactly one logical queue job per date (both schedulers) | **PASS** (local model) | 12 scenarios, `sameJobBothTriggers=true` |
| Only one worker claim winner | **PASS** (local model) | scenarios 3, 10 — second claim `none` |
| Duplicate dispatch does not duplicate processing | **PASS** (local model) | scenario 10 dispatcher `duplicate-skip`; B2 regression 36/36 |
| Exactly one publication (simulated) | **PASS** (local model) | ledger dedupe, publications=1 every scenario |
| Uncertain publication verified before retry | **PASS** (local model) | scenario 11 readback→decision→deduped retry |
| Recovery preserves attempts + lease safeguards | **PASS** (local model) | scenarios 8, 12 attempts 1→2 no reset |
| B1–B4 regression | **PASS** | 25/25, 36/36, 50/50, 40/40; workflow checks 11/11 + 12/12 |
| **Live managed dual-scheduler rehearsal** | **NOT VERIFIED** | কোনো live dispatch করা হয়নি; simulator local model only |
| **Live rehearsal publication + destination readback** | **NOT VERIFIED** | isolated rehearsal publication destination/credentials যাচাই করা হয়নি এই ধাপে |
| Production scheduler replacement | **NOT AUTHORIZED / NOT DONE** | production cron/workflow/DB untouched |

## 5. Security / isolation verification

- Production Supabase ref scan (B5 files): **0 occurrences**।
- Simulator-এ কোনো `fetch(`/network/DB path নেই; কোনো Facebook path নেই; explicitly "LOCAL MODEL … NOT VERIFIED" marker আছে (test দ্বারা assert করা)।
- Existing rehearsal workflows (`phase-b-queue-worker-rehearsal.yml`, `phase-b-monitor-rehearsal.yml`) `workflow_dispatch` only + `confirm=true` gate — B5-এ কোনো workflow তৈরি/পরিবর্তন/dispatch হয়নি।
- কোনো secret value log/print হয়নি; কোনো production secret reference নেই।
- Production-এ কোনো DB access/mutation, cron change, publishing বা Facebook call হয়নি।

## 6. Changed files (additive only)

- `scripts/phase-b/dual-scheduler.mjs` (new) — dual-scheduler simulator + 12 scenarios
- `scripts/phase-b/test-dual-scheduler.mjs` (new) — 57 assertions
- `scripts/phase-b/phase-b5-dual.d2` + `scripts/phase-b/phase-b5-dual.png` (new) — architecture diagram
- `PHASE-B-B5-REPORT-2026-12-28.md` (new) — this report

কোনো existing file modified হয়নি। Untracked পুরনো report/md ফাইল ও `scripts/daily-content/dry-run-report.json` modification এই commit-এর বাইরে রাখা হয়েছে।

## 7. Test evidence

```
node scripts/phase-b/test-dual-scheduler.mjs   -> 57 PASS, 0 FAIL
node scripts/phase-b/test-queue-worker.mjs     -> 25 PASS, 0 FAIL
node scripts/phase-b/test-dispatch.mjs         -> 36 PASS, 0 FAIL
node scripts/phase-b/test-retry-policy.mjs     -> 50 PASS, 0 FAIL
node scripts/phase-b/test-monitor.mjs          -> 40 PASS, 0 FAIL
check-workflow.mjs                              -> All PASS (11/11)
check-monitor-workflow.mjs                      -> All PASS (12/12)
```

Offline CI run ID ও commit SHA push-এর পর এই report-এর সাথে final message-এ দেওয়া হবে (push-triggered CI; কোনো workflow dispatch নয়)।

## 8. Rollback

B5 সম্পূর্ণ additive ও local-only: rollback = B5 commit revert করা (`git revert <b5-sha>`) অথবা নতুন 4টি ফাইল মুছে ফেলা। কোনো DB object, cron, secret, workflow বা production state তৈরি হয়নি, তাই rollback-এর কোনো data cleanup লাগে না।

## 9. Remaining production blockers

1. Live managed rehearsal-এ dual-scheduler scenarios চালানো হয়নি — আলাদা owner approval + isolated rehearsal dispatch লাগবে।
2. Actual rehearsal publication proof (publication record + destination readback) NOT VERIFIED — verified isolated rehearsal destination ও rehearsal credentials প্রয়োজন।
3. Production scheduler replacement (GitHub cron → queue/`pg_cron` cutover) অনুমোদিত নয়; production এখনো existing GitHub schedule-এ চলছে (2026-12-28-এর missed scheduled event-এর GitHub internal cause এখনো unverified)।
4. B4 live alert delivery এখনো NOT VERIFIED (কোনো webhook/sink secret তৈরি/ব্যবহার হয়নি)।

**STOP after B5. B6 শুরু করা হয়নি — separate owner approval প্রয়োজন।**
