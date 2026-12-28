# Phase B — B1 Stage Report (queue worker, rehearsal only)

Date: 2026-12-28 · Baseline: `6919d82b1180c8ab3fc43f6d456aa62cae158a5f`
(verified: local HEAD == origin/main == baseline before development)
Scope: B1 worker + B2 dispatch/idempotency design. Rehearsal only.
No dispatch executed in this stage; no production access.

## 1. Architecture and data flow

See `scripts/phase-b/phase-b-architecture.png` (source:
`scripts/phase-b/phase-b-architecture.d2`).

```
pg_cron / watchdog (rehearsal DB)
  -> enqueue_daily_job(date, source)        [1 row/date, idempotent]
  -> Phase B worker (workflow_dispatch, B1)
       1. assert rehearsal identity (Management API) — fail closed
       2. claim_daily_job(worker, 15, 1)      [SKIP LOCKED, lease]
       3. verify kolkata_date == today (Asia/Kolkata)
       4. plan_only  (EXISTING edge action, reused)
       5. dispatch EXISTING poster rehearsal workflow
            (renders -> QC -> set_poster -> publish_planned)
  -> daily_content_publications (rehearsal): planned -> published
```

Production is unreachable from this path: the rehearsal ref is
hardcoded, identity is asserted before SQL, and the production ref
appears 0 times in all new files (verified by scan + tests).

## 2. Files changed (all additive, no existing file modified)

| File | Purpose |
|---|---|
| `scripts/phase-b/queue-worker.mjs` | B1 worker: identity assert, claim, today-check, plan_only reuse, poster dispatch, lifecycle updates, retry/dead-letter marking |
| `scripts/phase-b/DISPATCH-DESIGN.md` | B2 authentication + idempotency design (documented before sensitive integration) |
| `scripts/phase-b/test-queue-worker.mjs` | Offline tests (25 checks) |
| `scripts/phase-b/check-workflow.mjs` | Workflow structure/safety checks (11 checks) |
| `scripts/phase-b/phase-b-architecture.d2` + `.png` | Architecture diagram |
| `.github/workflows/phase-b-queue-worker-rehearsal.yml` | New workflow: `workflow_dispatch` only, boolean `confirm` gate, `permissions: contents: read, actions: write` |

## 3. Worker execution lifecycle

`claim (planning) -> plan_only ok (planned, publication_id recorded)
-> poster dispatched (rendering) -> [poster workflow publishes]`.
Transient failure -> `failed` + exponential backoff
(60s·2^(n-1), capped 1920s) + `last_error`. Permanent failure
(401/403/paused/gate_hold/validation/authenticity) -> `quarantined`,
never retried as transient. `attempts >= max_attempts` ->
`dead_letter`. All worker UPDATEs are lease-guarded
(`WHERE lease_owner = :worker`). The worker never marks `published`
itself — publish verification belongs to the poster workflow + B4.

## 4. Dispatch authentication design (B2)

Documented in `scripts/phase-b/DISPATCH-DESIGN.md` before
implementation: queue row = source of truth; Management-API token
for SQL; rehearsal cron secret for edge calls; job-scoped
`GITHUB_TOKEN` (`actions: write`, this workflow only) for poster
dispatch; pg_net → GitHub live dispatch deferred to B6 pending an
owner-approved Vault credential (dry-run only until then, as proven
in Phase A.1). Duplicate dispatch is harmless at every layer
(UNIQUE date → SKIP LOCKED claim → edge dedupe → poster pre-check →
publish dedupe).

## 5. Test results

| Check | Result | Evidence |
|---|---|---|
| Offline unit/static tests | **PASS 25/25** | `node scripts/phase-b/test-queue-worker.mjs` |
| Workflow structure checks | **PASS 11/11** | `node scripts/phase-b/check-workflow.mjs` |
| JS syntax | **PASS** | `node --check` both scripts |
| Production ref scan (new files) | **PASS (0 hits)** | grep |
| Push-trigger analysis | **PASS** | New workflow is `workflow_dispatch` only — push runs only existing offline CI (`daily-content-tests.yml`) |
| Managed rehearsal execution | **NOT VERIFIED** | No dispatch in B1 (needs separate approval) |
| Retry/dead-letter e2e in DB | **NOT VERIFIED** | Policy unit-tested offline; e2e rehearsal is B3 |
| Alert delivery | **NOT VERIFIED** | B4 stage |

## 6. Security review

Least-privilege, names-only secrets (`SUPABASE_ACCESS_TOKEN`,
`REHEARSAL_CRON_SECRET`), `::add-mask::` applied, fail-closed
identity + today checks, lease-guarded writes, no direct writes to
`daily_content_publications`, no Facebook path, no production
credentials referenced. Worker reuses existing pipeline logic —
nothing rewritten.

## 7. Rollback

Remove the new workflow file + `scripts/phase-b/` (single revert
commit). Queue table/functions in rehearsal are idempotent
(`CREATE ... IF NOT EXISTS`) and droppable with the Phase A.1
cleanup SQL. Production rollback: not applicable — nothing
production was changed.

## 8. Remaining blockers before production readiness

B3 e2e retry/dead-letter rehearsal; B4 monitoring + real alert
delivery test; B5 dual-scheduler exactly-once proof; B6 unattended
≥3-day rehearsal + pg_net credential design; written cutover plan;
separate owner approval for each production step.

**STOP after B1. B2 design is documented above; B3 requires review
of this stage. No dispatch was made; production untouched.**
