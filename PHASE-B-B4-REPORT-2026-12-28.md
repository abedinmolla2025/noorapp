# Phase B — B4 Stage Report (monitoring, heartbeat & alerting, rehearsal only)

Date: 2026-12-28 · Baseline: `2893f0b1269cff65f9f832c8b9901b8c31073eef`
(verified: local HEAD == origin/main == B3 commit before development)
Scope: B4 development + offline/mocked tests only. **No live alert
delivery performed** (§6/§8 boundary). No production access, no
production files changed, no production notification destination.

## 1. Implemented vs missing (honest inventory at B3)

| Capability | B3 status | B4 status |
|---|---|---|
| Queue state visibility | Worker/dispatcher logs only | **Implemented** read-only snapshot + summary metrics |
| Scheduler heartbeat / missed-job detection | **Absent** (documented need only) | **Implemented** (`evaluateHealth`) |
| Worker heartbeat / stuck detection | **Absent** | **Implemented** (heartbeat age, stuck processing, lease proximity) |
| Expired-lease alerting | Reclaim existed (B3) | **Implemented** (critical alert + operator action) |
| Quarantine / dead-letter alerts | **Absent** | **Implemented** (critical, with history-aware actions) |
| Publishing health signals | **Absent** | **Implemented** (stuck publishing, uncertain outcome) |
| Dispatch health | B2 outcomes existed | **Surfaced** via repeated-failure/stale signals; dispatcher outcomes feed the same incident model |
| Alert delivery | **Absent** | **Implemented mechanism** (webhook sink, dry-run default); live rehearsal delivery **NOT VERIFIED** |
| Dedup/cooldown/recovery notices | **Absent** | **Implemented** |
| Monitor-down fail-loud | **Absent** | **Implemented** (own failure ⇒ critical incident, ok=false) |
| Scheduled monitor cadence | — | Deferred to B6/cutover decision (manual dispatch in B4) |

## 2. Monitoring architecture

See `scripts/phase-b/phase-b4-monitor.d2` (+ `.png`).

```
rehearsal DB (queue + history)
  ^  watchdog reclaim/enqueue        ^  worker lease-guarded updates (B3)
  |                                  |
  +---- monitor (B4, READ-ONLY) -----+
        identity assert -> SELECT snapshot -> evaluateHealth
        -> dedup/cooldown -> rehearsal sink (dry-run default)
        -> recovery notices when incidents clear
        -> monitor-down (critical) if evaluation/delivery fails
```

The monitor never claims, enqueues, retries, or publishes. All
recovery stays with the B3 worker/watchdog safeguards.

## 3. Heartbeat design

| Signal | Source | Freshness rule |
|---|---|---|
| Scheduler heartbeat | Latest job `created_at` (watchdog */15 enqueues/catches up) | Stale if > 45 min (3 missed beats) |
| Worker heartbeat | In-flight job `updated_at`/`worker_heartbeat_at` | Stale if > 20 min while in-flight |
| Lease proximity | `lease_expires_at` | Warning inside 5 min |
| Daily job existence | Job for IST today | Critical if missing beyond 30-min grace after window start |

## 4. Metrics and thresholds (`THRESHOLDS` in `monitor.mjs`)

Missed-job grace 30m · scheduler stale 45m · worker stale 20m ·
stuck processing 30m · lease proximity 5m · repeated failures ≥3
attempts · alert cooldown 60m per fingerprint. Summary snapshot:
pending / failed / in-flight / quarantined / dead-letter /
published counts, expired-lease count, last successful job time.

## 5. Alert severity matrix

| Severity | Incidents | Delivery rule |
|---|---|---|
| **critical** | missed daily job, stale scheduler heartbeat, expired lease not recovered, quarantine, dead-letter, publishing verification failure, duplicate job creation, monitor-down | Delivered immediately; a NEW critical fingerprint is never suppressed |
| **warning** | pending-too-long, stale worker heartbeat, stuck worker, lease proximity, repeated transient failures, uncertain publication | Delivered, then cooldown-suppressed per fingerprint |
| **info** | recovery notices (incident cleared) | Delivered once on clear |

Every alert carries: severity, Kolkata date, job ID (when known),
failure category, last known state, detection timestamp,
suggested operator action. Secrets are redacted from payloads.

## 6. Deduplication strategy

Fingerprint = incident type + job/date scope. Repeats inside the
60-minute cooldown are suppressed (counted, not sent). A new
critical fingerprint always passes. Recovery notices fire once
when a fingerprint disappears from the current evaluation.
Grouping is by fingerprint, so one incident produces one alert
thread; distinct incidents are never merged away.

## 7. Files changed

| File | Change |
|---|---|
| `scripts/phase-b/monitor.mjs` | **New** — evaluation, dedup, delivery, fail-loud monitor run, CLI (dry-run default) |
| `scripts/phase-b/test-monitor.mjs` | **New** — 40 mocked checks |
| `scripts/phase-b/check-monitor-workflow.mjs` | **New** — 12 workflow safety checks |
| `.github/workflows/phase-b-monitor-rehearsal.yml` | **New** — manual-only, read-only (`contents: read`), dry-run alerts default |
| `scripts/phase-b/phase-b4-monitor.d2` + `.png` | **New** — architecture diagram |
| `PHASE-B-B4-REPORT-2026-12-28.md` | **New** — this report |

No existing worker/dispatcher/retry files were modified in B4.

## 8. Offline test results

Required §7 list — all **PASS** (mocked, no network/DB):
missed schedule ✓ · stale heartbeat (scheduler + worker) ✓ ·
stuck worker ✓ · expired lease (+ proximity) ✓ · dead-letter ✓ ·
quarantine ✓ · publishing verification failure ✓ · uncertain
publication ✓ · dedup + cooldown + new-critical-never-suppressed
✓ · recovery notice ✓ · secret redaction ✓ · monitor-system
failure (monitor-down, incl. production-identity refusal) ✓ ·
healthy→ok ✓.

Delivery mechanism (mocked transport): success ✓ · invalid
destination (404 → delivery-failed) ✓ · auth failure (401 →
auth-failed) ✓ · timeout ✓ · dry-run sends nothing ✓.

Regression: B1 **25/25** · B2 **36/36** · B3 **50/50** · B4
**40/40** · workflow checks **11/11 + 12/12** · production-ref
scan **0 hits**.

## 9. Actual rehearsal alert-delivery evidence

**NOT VERIFIED.** No live webhook was contacted in B4 (no
rehearsal sink secret was created or used). Claiming delivery
works would violate §6. Live test plan (separate approval):
provision a rehearsal-only sink URL secret (`ALERT_SINK_URL`),
seed a rehearsal incident (e.g. expired lease), run the monitor
workflow with `execute_alerts=true`, and capture the sink-side
receipt. Until then, delivery = mechanism-tested only.

## 10. Security review

Read-only by construction (identity GET + SELECT; asserted by
tests: no claim/enqueue SQL strings, no publication writes);
rehearsal-only hardcoding + identity refusal (production ref ⇒
monitor-down, never silent-ok); dry-run delivery default;
redaction in payloads/logs; least-privilege workflow token
(`contents: read` only); no production destinations/credentials.

## 11. Rollback

Revert the B4 commit (removes monitor script, tests, workflow,
diagram, report). No DB objects were created by B4. Production:
not applicable — nothing production was changed.

## 12. Remaining NOT VERIFIED items

- Live rehearsal alert delivery to a real sink (§9 plan).
- Monitor cadence/schedule (B6 or cutover decision).
- End-to-end: incident seeded in rehearsal DB → alert received.
- B5 dual-scheduler, B6 unattended ≥3-day rehearsal — next stages.

**STOP after B4. B5 requires separate review and approval.
No live delivery performed; production untouched.**
