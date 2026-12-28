# Phase B — B2 Stage Report (secure dispatch & idempotency, rehearsal only)

Date: 2026-12-28 · Baseline: `2e82088c02dcbbf868a9fae293c57b21fc74dccc`
(verified: local HEAD == origin/main == B1 commit before development)
Scope: B2 implementation only. **No live dispatch performed.**
No production access; no production files changed.

## 1. Implemented vs documented (honest inventory at B1)

| Capability | B1 status | B2 status |
|---|---|---|
| Manual `workflow_dispatch` worker run | Implemented | Unchanged |
| Identity assert before SQL | Implemented (worker) | + dispatcher-side assert |
| Strict dispatch request validation | **Documented only** | **Implemented** (`validateDispatchRequest`) |
| Job/date/idempotency eligibility from queue | **Documented only** | **Implemented** (`evaluateEligibility`) |
| Duplicate dispatch → safe no-op | Partial (claim-level) | **Implemented at dispatcher** (`duplicate-skip`, zero dispatch sent) |
| Worker-started verification | **Absent** | **Implemented** (run-list polling) |
| Worker-claimed-intended-job verification | **Absent** | **Implemented** (queue readback, lease_owner = `phase-b-worker-<run_id>`) |
| Timeout/uncertain handling | **Absent** | **Implemented** (verify, never blind-retry) |
| Targeted job binding | **Absent** | **Implemented** (worker fails closed on mismatch) |
| Secret redaction in logs | Workflow-level masks | **Implemented** (dispatcher + worker log redaction) |
| pg_net → GitHub live dispatch | Deferred (B6) | Still deferred — dry-run only |

## 2. Architecture and dispatch flow

```
Dispatcher (scripts/phase-b/dispatch.mjs)          [dry-run default]
  1. validate {jobId UUID, kolkataDate real date, key=daily:<date>}
  2. assert rehearsal identity (Management API)     [fail closed]
  3. read queue row -> evaluateEligibility
       eligible        -> dispatch (only with --execute)
       duplicate-skip  -> STOP, no dispatch sent
       refused-*       -> STOP, no dispatch sent
  4. POST GitHub dispatch (confirm, expected_job_id, expected_kolkata_date)
  5. poll run list -> worker run started?
  6. queue readback -> lease_owner == phase-b-worker-<run_id> ?
Worker (queue-worker.mjs)
  - identity assert -> claim -> MUST match expected job/date
    (else release lease + fail closed) -> existing pipeline
```

## 3. Files changed

| File | Change |
|---|---|
| `scripts/phase-b/dispatch.mjs` | **New** — B2 dispatcher (library + CLI) |
| `scripts/phase-b/test-dispatch.mjs` | **New** — 36 mocked checks |
| `scripts/phase-b/queue-worker.mjs` | Modified — `EXPECTED_JOB_ID`/`EXPECTED_KOLKATA_DATE` binding + log redaction |
| `.github/workflows/phase-b-queue-worker-rehearsal.yml` | Modified — `expected_job_id` / `expected_kolkata_date` inputs + env + format guards |
| `scripts/phase-b/DISPATCH-DESIGN.md` | Modified — B2 implementation status section |
| `PHASE-B-B2-REPORT-2026-12-28.md` | **New** — this report |

No existing production workflow, edge function, or pipeline logic
was modified.

## 4. Authentication design (as implemented)

- Dispatcher → Supabase Management API: `SUPABASE_ACCESS_TOKEN`.
- Dispatcher → GitHub dispatch API: `GITHUB_TOKEN` (job-scoped;
  CLI use requires a caller-provided token in env — never stored).
- Worker → edge function: `REHEARSAL_CRON_SECRET` (unchanged).
- All secret values redacted from results and logs; names only in
  files. 401/403 from GitHub = `auth-failed`, exactly one attempt.

## 5. Idempotency implementation

Repeated dispatch for the same logical job cannot double-process:
dispatcher reads the queue row first and sends **zero** dispatches
for planning/planned/rendering/publishing/published
(`duplicate-skip`); concurrent workers are serialized by
`FOR UPDATE SKIP LOCKED`; targeted binding prevents a stray claim;
edge dedupe, poster pre-check, and publish dedupe remain the
publication-side guards (unchanged, not rewritten).

## 6. Failure and timeout handling (outcomes)

`invalid-request` (zero network) · `auth-failed` · `identity-failed`
· `queue-read-failed` · `duplicate-skip` · `refused-*` ·
`dry-run` · `uncertain-dispatch` (timeout + no run) ·
`worker-not-started` (204 + no run) · `worker-finished-no-claim` ·
`claim-not-verified` · `verified-claimed` (only proof of execution).
HTTP 204 is treated as "requested", never as success.

## 7. Offline test evidence

| Suite | Result |
|---|---|
| `test-dispatch.mjs` (mocked fetch) | **PASS 36/36** — validation, eligibility ×9, redact, identity ×3 (incl. production-ref refusal), dry-run, duplicate ×2, 401 single-attempt, worker-not-started, timeout-recovered, timeout-uncertain, happy-path verified-claimed, secret-redaction, static assertions |
| `test-queue-worker.mjs` (B1 regression) | **PASS 25/25** |
| `check-workflow.mjs` | **PASS 11/11** |
| `node --check` (all scripts) | **PASS** |
| Production ref scan (Phase B files) | **PASS — 0 occurrences** |
| Offline CI (push-triggered) | See run ID in final chat report |

Required B2 test list coverage: duplicate dispatch ✓ · invalid
auth ✓ · wrong identity ✓ · timeout/uncertain ✓ · worker-not-
started ✓ · repeated dispatch ✓ (duplicate-skip on leased +
published) · secret redaction ✓ · offline CI ✓.

## 8. Security review

Fail-closed at every boundary (invalid request → no network; wrong
identity → no SQL; ineligible row → no dispatch; mismatched claim
→ lease released, nothing processed). Least-privilege tokens;
redaction everywhere; rehearsal-only by hardcoding + identity
assert + ref scans. No production secrets referenced.

## 9. Rollback

Revert this stage's commit (removes `dispatch.mjs`, tests, report;
restores worker/workflow/design to B1 state). No DB objects were
created by B2 code paths in this stage (no live run executed).

## 10. Remaining NOT VERIFIED items

- Live dispatcher → GitHub dispatch → worker claim on managed
  rehearsal (needs separate owner approval for `--execute`).
- pg_net → GitHub authenticated dispatch (B6 credential design).
- B3 retry/dead-letter e2e, B4 alert delivery, B5 dual-scheduler,
  B6 unattended ≥3-day rehearsal — subsequent stages.

**STOP after B2. B3 requires separate review and approval.
No dispatch was performed; production untouched.**
