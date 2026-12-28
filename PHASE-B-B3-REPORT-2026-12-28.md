# Phase B — B3 Stage Report (retry, lease recovery & dead-letter, rehearsal only)

Date: 2026-12-28 · Baseline: `5d0f27ba767a83ae095325e9cbebdde05964d82c`
(verified: local HEAD == origin/main == B2 commit before development)
Scope: B3 development + offline tests only. **No live managed
rehearsal dispatch performed** (per §7 boundary). No production
access; no production files changed.

## 1. Implemented vs missing (honest inventory at B2)

| Capability | B2 status | B3 status |
|---|---|---|
| Backoff formula (policy only) | Offline-tested constants | **Implemented in worker path** via `decideFailure` |
| Transient → failed + backoff | Partial (inline code, untested e2e) | **Implemented + unit-tested** (`retry-policy.mjs`) |
| Permanent → quarantined | Partial (inline regex) | **Completed** — all owner classes: 401/403, identity, paused, gate_hold, validation, authenticity |
| Max-attempts → dead_letter | Partial (no history) | **Implemented** with reason + execution history |
| execution_history | **Absent** | **Implemented** (bounded 20, appended every attempt/outcome; column added idempotently) |
| Watchdog reclaim in worker schema | **Absent** (only claim fn ensured) | **Implemented** (`reclaim_expired_daily_jobs` + `run_daily_watchdog` ensured idempotently) |
| Lease-loss / stale-worker detection | **Absent** (owner-guard only, expiry not checked) | **Implemented** — lease re-verified before every step + immediately before poster dispatch; all transitions owner+expiry guarded |
| Lease renewal | **Absent** | **Implemented** (guarded `renewLease`) |
| Uncertain publication handling | Documented only | **Implemented as policy** (`decideUncertainRetry`: verified→decide, unknown→hold, never blind-retry) |
| Retry e2e on managed DB | NOT VERIFIED | **Still NOT VERIFIED** — needs separate approval (plan in §8) |

## 2. Retry and failure-state architecture

See `scripts/phase-b/phase-b3-states.png` (source `.d2`).

```
pending --claim--> planning --plan_ok--> planned --poster dispatch--> rendering
   ^                  |  |                    |                            |
   |                  |  +-- transient --> failed (+backoff)               +-- poster flow --> publishing --> published
   |                  |  +-- permanent --> quarantined                     |
   |                  |  +-- attempts>=max --> dead_letter                 |
   |                  +-- lease expired (crash)                             |
   +---- watchdog reclaim (same job id, attempts preserved) <---------------+
```

Retry identity: the SAME queue row is reused for every attempt
(`kolkata_date` + `idempotency_key` unchanged); reclaim preserves
`attempts`, so retries are bounded by `max_attempts` and can never
loop infinitely. Publication dedupe (edge/poster) is untouched.

## 3. Files changed

| File | Change |
|---|---|
| `scripts/phase-b/retry-policy.mjs` | **New** — pure policy (`backoffSeconds`, `classifyError`, `decideFailure`, `appendHistory`, `decideUncertainRetry`) + guarded SQL builders + reclaim/watchdog SQL |
| `scripts/phase-b/queue-worker.mjs` | Modified — B3 integration: lease assert before each step, lease renewal, expiry-guarded transitions, history appends, reclaim/watchdog ensured, `execution_history` column |
| `scripts/phase-b/test-retry-policy.mjs` | **New** — 50 offline checks covering all 12 required scenarios |
| `scripts/phase-b/phase-b3-states.d2` + `.png` | **New** — state-transition diagram |
| `PHASE-B-B3-REPORT-2026-12-28.md` | **New** — this report |

No workflow file changes were needed in B3 (worker env unchanged).

## 4. Retry/backoff implementation

`60s × 2^(attempts−1)`, capped at 1920s (owner policy, unchanged):
60 / 120 / 240 / 480 / 960 / 1920. `next_attempt_at` is set in SQL
(`now() + interval`), so a retry cannot fire early even if a
dispatcher runs again; `claim_daily_job` already filters
`next_attempt_at <= now() AND attempts < max_attempts`.

## 5. Lease and stale-worker protection

- `assertLeaseHeld` runs before the pipeline, before `plan_only`,
  before the `planned` transition, and **immediately before the
  poster dispatch** (the publication-affecting step).
- Every transition SQL requires `lease_owner = :worker AND
  lease_expires_at > now()`; 0 rows ⇒ abort with explicit error,
  poster NOT dispatched.
- Failure recording requires `lease_owner = :worker` (expiry not
  required there — recording a failure for a just-expired,
  not-yet-reclaimed lease is safe; after reclaim the new owner
  overwrites state, and the stale worker's guarded writes affect
  0 rows).
- `renewLease` extends expiry under the same guards.
- Watchdog `reclaim_expired_daily_jobs` returns expired
  planning/rendering/publishing jobs to `pending` with a history
  event; a new worker then claims the SAME job.

## 6. Dead-letter implementation

On `attempts >= max_attempts` (transient path): status →
`dead_letter`, lease cleared, `last_error` = final error,
`execution_history` retains the bounded attempt trail (including
the dead-letter entry with reason `max attempts N/N reached: ...`).
Dispatcher eligibility already refuses `dead_letter`
(`refused-dead-letter`, B2) — no further dispatch is sent.

## 7. Offline test results (all 12 required scenarios)

| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | Transient failure + retry | **PASS** | `test-retry-policy.mjs` §1 |
| 2 | Exponential backoff | **PASS** | §2 (60…1920 exact) |
| 3 | Max-attempt enforcement | **PASS** | §3 |
| 4 | Permanent quarantine (7 classes) | **PASS** | §4 |
| 5 | Dead-letter transition | **PASS** | §5 (SQL + reason + history) |
| 6 | Worker crash during lease | **PASS** (policy/SQL) | §6; e2e **NOT VERIFIED** |
| 7 | Lease expiry + recovery | **PASS** (policy/SQL) | §7; e2e **NOT VERIFIED** |
| 8 | Stale-worker protection | **PASS** | §8 (guards + worker asserts) |
| 9 | Retry after recovery | **PASS** | §9 (identity + history) |
| 10 | Duplicate retry prevention | **PASS** | §10 |
| 11 | Publishing timeout/uncertain | **PASS** (policy) | §11; live poster timeout **NOT VERIFIED** |
| 12 | Secret redaction | **PASS** | §12 + B2 suite |

Regression: B1 suite **25/25 PASS** · B2 suite **36/36 PASS** ·
workflow checks **11/11 PASS** · production-ref scan **0 hits**.

## 8. Managed rehearsal test plan (needs separate approval — NOT executed)

1. Enqueue a rehearsal job for a far-future test date; claim with
   worker A; kill A mid-lease; run watchdog reclaim; claim with
   worker B; assert same job id, attempts preserved, B completes.
2. Force 6 transient failures (mock plan_only 503 via env-gated
   rehearsal hook or SQL-seeded attempts) → assert `dead_letter`
   + history; assert dispatcher returns `refused-dead-letter`.
3. Seed permanent failure (paused settings) → assert `quarantined`
   and zero retries after backoff windows.
4. Stale-worker drill: claim as A, reclaim to B, attempt A's
   transitions → assert 0 rows affected, poster not dispatched.
5. Rollback: drop B3 functions/column in rehearsal; re-run B1
   worker ensure-schema; assert clean state.

## 9. Security review

Fail-closed classification (unknown errors default transient ONLY
for retry scheduling; all owner-listed permanent classes explicit);
history is bounded (no unbounded growth); SQL builders escape all
values; lease guards on every write; no publication-table writes;
no production ref/secrets; redaction retained from B2.

## 10. Rollback

Revert the B3 commit. DB-side (rehearsal only, when applied):
`DROP FUNCTION reclaim_expired_daily_jobs, run_daily_watchdog`
(worker re-creates claim fn idempotently; `execution_history`
column is additive and harmless if left). Production: not
applicable — nothing production was changed.

## 11. Remaining NOT VERIFIED items

- Managed-rehearsal e2e: crash/reclaim/rescue, dead-letter,
  quarantine, stale-worker — plan in §8, needs separate approval.
- Live poster-workflow timeout behaviour under the queue (B5/B6).
- B4 monitoring/alert delivery, B5 dual-scheduler, B6 unattended
  ≥3-day rehearsal — subsequent stages.

**STOP after B3. B4 requires separate review and approval.
No live dispatch performed; production untouched.**
