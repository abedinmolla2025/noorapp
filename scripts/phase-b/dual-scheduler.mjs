// Phase B5 (rehearsal only) — dual-scheduler safety simulator.
//
// Simulates the migration-window overlap where BOTH schedulers can
// fire for the same Kolkata date:
//   Path G (GitHub): scheduled workflow -> enqueue_daily_job(date,'github_schedule')
//   Path S (Supabase): pg_cron -> enqueue_daily_job(date,'pg_cron')
// Both MUST converge on exactly one queue row (UNIQUE kolkata_date +
// ON CONFLICT DO NOTHING), exactly one claim winner (SKIP LOCKED),
// and exactly one publication (edge dedupe — modelled here as a
// publication ledger keyed by kolkata_date, mirroring the real
// edge function's planned/deduped contract).
//
// This module is a LOCAL MODEL with mocked transport. It performs
// no network calls and no database writes. Live managed-rehearsal
// execution of these scenarios requires separate owner approval
// and is reported NOT VERIFIED until then (B5 §4: exactly-once
// publication is never claimed from queue uniqueness alone — the
// publication ledger/readback below is the evidence object, and
// the live rehearsal publication record remains to be verified).

import { evaluateEligibility, validateDispatchRequest } from "./dispatch.mjs";
import { decideFailure, decideUncertainRetry, appendHistory } from "./retry-policy.mjs";

// ------------------------------------------------------------------
// In-memory queue mirroring the Phase A schema semantics:
// UNIQUE(kolkata_date), UNIQUE(idempotency_key),
// enqueue = INSERT ... ON CONFLICT (kolkata_date) DO NOTHING,
// claim = eligible rows only, SKIP LOCKED (single-threaded model:
// first claim wins, later claims see the row as leased).
// ------------------------------------------------------------------
export function createQueue() {
  const rows = new Map(); // kolkata_date -> row
  let seq = 0;
  return {
    rows,
    enqueue(date, source) {
      const existing = rows.get(date);
      if (existing) {
        return { created: false, job: existing, source };
      }
      seq += 1;
      const job = {
        id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
        kolkata_date: date,
        idempotency_key: `daily:${date}`,
        status: "pending",
        attempts: 0,
        max_attempts: 6,
        lease_owner: null,
        lease_expires_at: null,
        publication_id: null,
        last_error: null,
        enqueued_by: source,
        execution_history: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      rows.set(date, job);
      return { created: true, job, source };
    },
    getByDate(date) { return rows.get(date) ?? null; },
    getById(id) { return [...rows.values()].find((r) => r.id === id) ?? null; },
    claim(workerId, { now = new Date(), leaseMinutes = 15 } = {}) {
      const due = [...rows.values()]
        .filter((r) => (r.status === "pending" || r.status === "failed")
          && r.attempts < r.max_attempts
          && (r.next_attempt_at ? new Date(r.next_attempt_at) <= now : true))
        .sort((a, b) => String(a.kolkata_date).localeCompare(String(b.kolkata_date)));
      if (!due.length) return null;
      const job = due[0];
      job.status = "planning";
      job.lease_owner = workerId;
      job.lease_expires_at = new Date(now.getTime() + leaseMinutes * 60000).toISOString();
      job.attempts += 1;
      job.updated_at = now.toISOString();
      return job;
    },
    reclaimExpired(now = new Date()) {
      let n = 0;
      for (const job of rows.values()) {
        if (["planning", "planned", "rendering", "publishing"].includes(job.status)
          && job.lease_expires_at && new Date(job.lease_expires_at) < now) {
          job.status = "pending";
          job.lease_owner = null;
          job.lease_expires_at = null;
          job.last_error = `${job.last_error ? job.last_error + " | " : ""}lease expired; reclaimed by watchdog`;
          job.execution_history = appendHistory(job.execution_history, [{ at: now.toISOString(), event: "lease-reclaimed" }]);
          job.updated_at = now.toISOString();
          n += 1;
        }
      }
      return n;
    },
  };
}

// Publication ledger: mirrors the edge contract — first publish for
// a date creates the record; repeats return deduped. This is the
// object B5 uses as "publication readback" evidence in simulation.
export function createPublicationLedger() {
  const byDate = new Map();
  let seq = 0;
  return {
    byDate,
    publish(date, { timeoutAfterPublish = false } = {}) {
      const existing = byDate.get(date);
      if (existing) return { published: false, deduped: true, publicationId: existing.id, uncertain: false };
      seq += 1;
      const rec = { id: `pub-${String(seq).padStart(4, "0")}`, kolkata_date: date, status: "published" };
      byDate.set(date, rec);
      // Timeout AFTER the write landed = the classic uncertain case:
      // caller cannot tell, but readback can.
      return { published: true, deduped: false, publicationId: rec.id, uncertain: timeoutAfterPublish };
    },
    readback(date) { return byDate.get(date) ?? null; },
    countForDate(date) { return byDate.has(date) ? 1 : 0; },
  };
}

const evidence = (scenario, fields) => ({ scenario, ...fields });

// ------------------------------------------------------------------
// Scenario runner. Each scenario returns an evidence object with the
// §4 proof fields. `opts` allows fault injection per scenario.
// ------------------------------------------------------------------
export function runDualSchedulerScenarios(date = "2026-12-30") {
  const results = [];
  const validReq = () => validateDispatchRequest({ jobId: "00000000-0000-4000-8000-000000000001", kolkataDate: date });

  // -- Scenario 1: GitHub scheduler triggers first ------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const e1 = q.enqueue(date, "github_schedule");
    const e2 = q.enqueue(date, "pg_cron"); // second trigger, same date
    const claim = q.claim("worker-G");
    const p1 = pub.publish(date);
    const p2 = pub.publish(date);
    results.push(evidence("1-github-first", {
      triggerSource: "github_schedule then pg_cron",
      kolkataDate: date,
      enqueueResult: `created=${e1.created} second_created=${e2.created}`,
      jobId: e1.job.id,
      idempotencyKey: e1.job.idempotency_key,
      sameJobBothTriggers: e1.job.id === e2.job.id,
      dispatchResult: "n/a (simulated)",
      workerRunId: "sim-worker-G",
      claimResult: claim ? `claimed by ${claim.lease_owner} attempts=${claim.attempts}` : "none",
      publicationIdentity: p1.publicationId,
      duplicatePublishDeduped: p2.deduped === true,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: e1.created && !e2.created && e1.job.id === e2.job.id && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 2: Supabase pg_cron triggers first ------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const e1 = q.enqueue(date, "pg_cron");
    const e2 = q.enqueue(date, "github_schedule");
    const claim = q.claim("worker-S");
    pub.publish(date);
    results.push(evidence("2-supabase-first", {
      triggerSource: "pg_cron then github_schedule",
      kolkataDate: date,
      enqueueResult: `created=${e1.created} second_created=${e2.created}`,
      jobId: e1.job.id,
      idempotencyKey: e1.job.idempotency_key,
      sameJobBothTriggers: e1.job.id === e2.job.id,
      dispatchResult: "n/a (simulated)",
      workerRunId: "sim-worker-S",
      claimResult: claim ? `claimed by ${claim.lease_owner} attempts=${claim.attempts}` : "none",
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: e1.created && !e2.created && e1.job.id === e2.job.id && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 3: both fire simultaneously -------------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    // Interleaved arrival in the same tick (model of concurrent SQL):
    const [eG, eS] = [q.enqueue(date, "github_schedule"), q.enqueue(date, "pg_cron")];
    const c1 = q.claim("worker-A");
    const c2 = q.claim("worker-B"); // must get nothing (SKIP LOCKED)
    pub.publish(date);
    results.push(evidence("3-simultaneous", {
      triggerSource: "github_schedule + pg_cron same tick",
      kolkataDate: date,
      enqueueResult: `created_gh=${eG.created} created_pg=${eS.created}`,
      jobId: eG.job.id,
      idempotencyKey: eG.job.idempotency_key,
      sameJobBothTriggers: eG.job.id === eS.job.id,
      dispatchResult: "two workers dispatched",
      workerRunId: "sim-worker-A",
      claimResult: `A=${c1 ? "won" : "none"} B=${c2 ? "won" : "none (skip-locked)"}`,
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: (eG.created !== eS.created) && eG.job.id === eS.job.id && c1 !== null && c2 === null && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 4: repeated GitHub trigger, same date ---------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const results4 = [q.enqueue(date, "github_schedule"), q.enqueue(date, "github_schedule"), q.enqueue(date, "github_schedule")];
    pub.publish(date); pub.publish(date);
    results.push(evidence("4-repeated-github", {
      triggerSource: "github_schedule x3",
      kolkataDate: date,
      enqueueResult: `created=${results4.map((r) => r.created).join(",")}`,
      jobId: results4[0].job.id,
      idempotencyKey: results4[0].job.idempotency_key,
      sameJobBothTriggers: results4.every((r) => r.job.id === results4[0].job.id),
      dispatchResult: "n/a (simulated)",
      workerRunId: "sim",
      claimResult: q.claim("worker-G") ? "claimed once" : "none",
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: results4.filter((r) => r.created).length === 1 && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 5: repeated Supabase trigger, same date -------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const rs = [q.enqueue(date, "pg_cron"), q.enqueue(date, "pg_cron"), q.enqueue(date, "watchdog")];
    pub.publish(date);
    results.push(evidence("5-repeated-supabase", {
      triggerSource: "pg_cron x2 + watchdog",
      kolkataDate: date,
      enqueueResult: `created=${rs.map((r) => r.created).join(",")}`,
      jobId: rs[0].job.id,
      idempotencyKey: rs[0].job.idempotency_key,
      sameJobBothTriggers: rs.every((r) => r.job.id === rs[0].job.id),
      dispatchResult: "n/a (simulated)",
      workerRunId: "sim",
      claimResult: q.claim("worker-S") ? "claimed once" : "none",
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: rs.filter((r) => r.created).length === 1 && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 6: one scheduler times out after the other succeeds -
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const ok = q.enqueue(date, "github_schedule");
    // pg_cron enqueue times out (uncertain) -> retried enqueue:
    const retry = q.enqueue(date, "pg_cron");
    const claim = q.claim("worker-G");
    pub.publish(date);
    results.push(evidence("6-timeout-after-success", {
      triggerSource: "github_schedule ok + pg_cron timeout->retry",
      kolkataDate: date,
      enqueueResult: `created=${ok.created} retry_created=${retry.created}`,
      jobId: ok.job.id,
      idempotencyKey: ok.job.idempotency_key,
      sameJobBothTriggers: ok.job.id === retry.job.id,
      dispatchResult: "timeout treated as uncertain; queue readback used",
      workerRunId: "sim-worker-G",
      claimResult: claim ? `claimed attempts=${claim.attempts}` : "none",
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: ok.job.id === retry.job.id && !retry.created && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 7: worker dispatch delayed --------------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    q.enqueue(date, "pg_cron");
    q.enqueue(date, "github_schedule"); // both enqueued before any dispatch
    // Delayed dispatch: job stays pending; watchdog catch-up enqueue
    // during the delay must still be a no-op duplicate.
    const late = q.enqueue(date, "watchdog");
    const claim = q.claim("worker-delayed");
    pub.publish(date);
    results.push(evidence("7-delayed-dispatch", {
      triggerSource: "pg_cron + github_schedule, dispatch delayed",
      kolkataDate: date,
      enqueueResult: `watchdog_during_delay_created=${late.created}`,
      jobId: q.getByDate(date).id,
      idempotencyKey: q.getByDate(date).idempotency_key,
      sameJobBothTriggers: late.job.id === q.getByDate(date).id,
      dispatchResult: "dispatched late, once",
      workerRunId: "sim-worker-delayed",
      claimResult: claim ? "claimed after delay" : "none",
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: !late.created && claim !== null && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 8: worker crashes after claiming --------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    q.enqueue(date, "github_schedule");
    const crashed = q.claim("worker-crash");
    const attemptsAfterCrash = crashed.attempts;
    // No further progress from crashed worker; lease expires.
    const later = new Date(new Date(crashed.lease_expires_at).getTime() + 60000);
    const reclaimed = q.reclaimExpired(later);
    const rescue = q.claim("worker-rescue", { now: later });
    pub.publish(date);
    results.push(evidence("8-crash-after-claim", {
      triggerSource: "github_schedule",
      kolkataDate: date,
      enqueueResult: "created=1",
      jobId: crashed.id,
      idempotencyKey: crashed.idempotency_key,
      sameJobBothTriggers: rescue?.id === crashed.id,
      dispatchResult: "rescue dispatch after reclaim",
      workerRunId: "sim-worker-rescue",
      claimResult: `crash_attempts=${attemptsAfterCrash} reclaimed=${reclaimed} rescue_attempts=${rescue?.attempts}`,
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: reclaimed === 1 && rescue?.id === crashed.id && rescue.attempts === attemptsAfterCrash + 1 && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 9: watchdog recovers a missed job -------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    // Missed schedule: neither scheduler fired. Watchdog catch-up:
    const wd = q.enqueue(date, "watchdog");
    const again = q.enqueue(date, "github_schedule"); // late GH fire
    const claim = q.claim("worker-W");
    pub.publish(date);
    results.push(evidence("9-watchdog-missed-job", {
      triggerSource: "watchdog catch-up, then late github_schedule",
      kolkataDate: date,
      enqueueResult: `watchdog_created=${wd.created} late_gh_created=${again.created}`,
      jobId: wd.job.id,
      idempotencyKey: wd.job.idempotency_key,
      sameJobBothTriggers: wd.job.id === again.job.id,
      dispatchResult: "dispatched after catch-up",
      workerRunId: "sim-worker-W",
      claimResult: claim ? "claimed" : "none",
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: wd.created && !again.created && wd.job.id === again.job.id && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 10: both trigger while job already leased -----------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const e = q.enqueue(date, "pg_cron");
    const first = q.claim("worker-first");
    // Both schedulers fire again while leased:
    const reG = q.enqueue(date, "github_schedule");
    const reS = q.enqueue(date, "pg_cron");
    const second = q.claim("worker-second"); // must be null
    const elig = evaluateEligibility(
      { ...q.getByDate(date) },
      validateDispatchRequest({ jobId: e.job.id, kolkataDate: date }),
    );
    pub.publish(date);
    results.push(evidence("10-both-while-leased", {
      triggerSource: "pg_cron + github_schedule while leased",
      kolkataDate: date,
      enqueueResult: `re_gh_created=${reG.created} re_pg_created=${reS.created}`,
      jobId: e.job.id,
      idempotencyKey: e.job.idempotency_key,
      sameJobBothTriggers: reG.job.id === e.job.id && reS.job.id === e.job.id,
      dispatchResult: `dispatcher eligibility=${elig.outcome}`,
      workerRunId: "sim-worker-first",
      claimResult: `first=${first ? "won" : "none"} second=${second ? "won" : "none (skip-locked)"}`,
      publicationIdentity: pub.readback(date)?.id ?? null,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: !reG.created && !reS.created && second === null && elig.outcome === "duplicate-skip" && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 11: publishing outcome uncertain --------------------
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const e = q.enqueue(date, "github_schedule");
    q.claim("worker-U");
    // Publish lands but the response times out (uncertain):
    const attempt = pub.publish(date, { timeoutAfterPublish: true });
    // B3 rule: verify by readback BEFORE any retry decision.
    const readback = pub.readback(date);
    const decision = decideUncertainRetry({ verifiedPublished: readback !== null });
    // Retry attempt after verification must dedupe, not duplicate:
    const retryPub = pub.publish(date);
    results.push(evidence("11-uncertain-publish", {
      triggerSource: "github_schedule",
      kolkataDate: date,
      enqueueResult: "created=1",
      jobId: e.job.id,
      idempotencyKey: e.job.idempotency_key,
      sameJobBothTriggers: true,
      dispatchResult: "publish response timed out (uncertain)",
      workerRunId: "sim-worker-U",
      claimResult: "claimed",
      publicationIdentity: readback?.id ?? null,
      verification: `readback=${readback ? "published" : "absent"} decision=${decision.outcome} retry_deduped=${retryPub.deduped}`,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: attempt.uncertain && readback !== null && decision.retry === false && retryPub.deduped === true && pub.countForDate(date) === 1,
    }));
  }

  // -- Scenario 12: recovery after failed scheduler/worker attempt --
  {
    const q = createQueue(); const pub = createPublicationLedger();
    const e = q.enqueue(date, "pg_cron");
    const first = q.claim("worker-flaky");
    const attempt1Snapshot = first.attempts;
    // Transient failure on attempt 1 -> failed + backoff (B3 policy):
    const decision = decideFailure(first, "temporary API 503", new Date().toISOString());
    first.status = "failed";
    first.lease_owner = null;
    first.lease_expires_at = null;
    first.next_attempt_at = new Date(Date.now() - 1000).toISOString(); // backoff elapsed (model)
    first.execution_history = appendHistory(first.execution_history, [decision.entry]);
    // Recovery: same job reclaimed by a new worker (attempts NOT reset):
    const second = q.claim("worker-recovery");
    pub.publish(date);
    const dupPub = pub.publish(date);
    results.push(evidence("12-recovery-after-failure", {
      triggerSource: "pg_cron",
      kolkataDate: date,
      enqueueResult: "created=1",
      jobId: e.job.id,
      idempotencyKey: e.job.idempotency_key,
      sameJobBothTriggers: second?.id === e.job.id,
      dispatchResult: "re-dispatch after backoff",
      workerRunId: "sim-worker-recovery",
      claimResult: `attempt1=${attempt1Snapshot} attempt2=${second?.attempts} history=${second?.execution_history.length}`,
      publicationIdentity: pub.readback(date)?.id ?? null,
      duplicatePublishDeduped: dupPub.deduped === true,
      finalState: q.getByDate(date).status,
      publications: pub.countForDate(date),
      pass: decision.outcome === "failed" && attempt1Snapshot === 1 && second?.id === e.job.id && second.attempts === 2 && pub.countForDate(date) === 1,
    }));
  }

  return results;
}

export function summarize(results) {
  return {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).map((r) => r.scenario),
  };
}
