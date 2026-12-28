// Phase B4 (rehearsal only) — monitoring, heartbeat & alerting.
//
// READ-ONLY with respect to content/publication: this module never
// publishes, retries, claims, or mutates queue/publication rows.
// It evaluates queue + heartbeat state, derives alerts, and
// delivers them through a rehearsal-safe webhook sink (or an
// injected transport in tests). Recovery remains the job of the
// existing worker/watchdog safeguards (B3).
//
// Fail-loud guarantee: if monitoring itself cannot read state or
// deliver a critical alert, it surfaces a `monitor-down` incident
// instead of silently reporting success.
//
// Safety:
//   - Hardcoded rehearsal project; identity asserted before reads.
//   - Dry-run by default: no webhook is contacted unless a sink URL
//     is explicitly configured AND execute=true.
//   - Alert dedup + cooldown prevents storms; a NEW critical
//     incident is never suppressed by an earlier alert.
//   - Secrets redacted from every payload/log.
//   - No production ref/secret/destination exists here.

export const REHEARSAL_REF = "cazdbxxffvdnsdatjsrx";
const PRODUCTION_REF = ["llicfie", "patzgllmjhzbw"].join("");
const SQL_URL = `https://api.supabase.com/v1/projects/${REHEARSAL_REF}/database/query`;
const PROJECT_URL = `https://api.supabase.com/v1/projects/${REHEARSAL_REF}`;

export const THRESHOLDS = {
  // Scheduler: a job for IST "today" must exist; watchdog enqueues
  // every 15 min, so absence > 30 min past the daily window = missed.
  missedJobGraceMinutes: 30,
  schedulerHeartbeatStaleMinutes: 45, // watchdog */15 -> 3 missed beats
  workerHeartbeatStaleMinutes: 20, // lease is 15 min; heartbeat older than lease+5
  stuckProcessingMinutes: 30, // in planning/rendering/publishing beyond 2 leases
  leaseExpiryProximityMinutes: 5, // warn when a held lease is about to expire
  repeatedFailureAttempts: 3, // same job transient-failed >= 3 times
  alertCooldownMinutes: 60, // per-incident-key suppression window
};

export const SEVERITY = { CRITICAL: "critical", WARNING: "warning", INFO: "info" };

export class MonitorError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) if (s) out = out.split(String(s)).join("[REDACTED]");
  return out;
}

const mins = (ms) => ms / 60000;
const parseTs = (v) => (v ? new Date(v).getTime() : NaN);

// ------------------------------------------------------------------
// Pure evaluation: state snapshot -> incidents (no I/O, fully tested)
// ------------------------------------------------------------------
export function evaluateHealth(state, nowIso, thresholds = THRESHOLDS) {
  const now = new Date(nowIso).getTime();
  const incidents = [];
  const push = (type, severity, fields) => incidents.push({
    type, severity,
    kolkataDate: fields.kolkataDate ?? state.todayKolkataDate ?? null,
    jobId: fields.jobId ?? null,
    category: fields.category,
    lastKnownState: fields.lastKnownState,
    detectedAt: nowIso,
    suggestedAction: fields.suggestedAction,
    fingerprint: fields.fingerprint,
  });

  const jobs = state.jobs ?? [];
  const todayJob = jobs.find((j) => String(j.kolkata_date) === String(state.todayKolkataDate)) ?? null;

  // A. Scheduler heartbeat / missed job
  if (!todayJob) {
    const ageMin = Number.isFinite(state.minutesSinceSchedulerWindowStart) ? state.minutesSinceSchedulerWindowStart : null;
    if (ageMin === null || ageMin > thresholds.missedJobGraceMinutes) {
      push("missed-daily-job", SEVERITY.CRITICAL, {
        category: "scheduler",
        lastKnownState: `no queue job for ${state.todayKolkataDate}`,
        suggestedAction: "Check pg_cron/watchdog enqueue (run_daily_watchdog); if the watchdog itself is down, restore it before re-dispatching. Never create a second job identity.",
        fingerprint: `missed-daily-job:${state.todayKolkataDate}`,
      });
    }
  } else if (todayJob.status === "pending" && Number.isFinite(state.minutesSinceSchedulerWindowStart)
    && state.minutesSinceSchedulerWindowStart > thresholds.missedJobGraceMinutes) {
    push("missed-daily-job", SEVERITY.WARNING, {
      category: "scheduler",
      jobId: todayJob.id,
      lastKnownState: `job ${todayJob.id} still pending ${Math.round(state.minutesSinceSchedulerWindowStart)}m after window start`,
      suggestedAction: "Dispatch the queue worker for this job (B2 dispatcher) or check why no worker claimed it.",
      fingerprint: `pending-too-long:${todayJob.id}`,
    });
  }

  const schedBeat = parseTs(state.lastSchedulerHeartbeatAt);
  if (!Number.isFinite(schedBeat) || mins(now - schedBeat) > thresholds.schedulerHeartbeatStaleMinutes) {
    push("stale-scheduler-heartbeat", SEVERITY.CRITICAL, {
      category: "scheduler-heartbeat",
      lastKnownState: Number.isFinite(schedBeat) ? `last heartbeat ${new Date(schedBeat).toISOString()}` : "no scheduler heartbeat recorded",
      suggestedAction: "Check pg_cron job schedule and run_daily_watchdog execution history in the rehearsal project.",
      fingerprint: "stale-scheduler-heartbeat",
    });
  }

  // B/C. Worker heartbeat, stuck jobs, expired leases, retries
  for (const j of jobs) {
    const inFlight = ["planning", "planned", "rendering", "publishing"].includes(j.status);
    const leaseExp = parseTs(j.lease_expires_at);
    const updated = parseTs(j.updated_at);

    if (inFlight && Number.isFinite(leaseExp) && leaseExp < now) {
      push("expired-lease-not-recovered", SEVERITY.CRITICAL, {
        category: "lease",
        jobId: j.id,
        lastKnownState: `status=${j.status} lease_owner=${j.lease_owner ?? "none"} lease_expired_at=${j.lease_expires_at}`,
        suggestedAction: "Run watchdog reclaim (reclaim_expired_daily_jobs); a new worker may then claim the same job. Do not dispatch a duplicate.",
        fingerprint: `expired-lease:${j.id}`,
      });
    } else if (inFlight && Number.isFinite(leaseExp) && mins(leaseExp - now) <= thresholds.leaseExpiryProximityMinutes && leaseExp > now) {
      push("lease-expiry-proximity", SEVERITY.WARNING, {
        category: "lease",
        jobId: j.id,
        lastKnownState: `status=${j.status} lease_owner=${j.lease_owner} expires in ${Math.max(0, Math.round(mins(leaseExp - now)))}m`,
        suggestedAction: "Worker should renew its lease (B3 renewLease) or finish; watchdog will reclaim after expiry.",
        fingerprint: `lease-proximity:${j.id}`,
      });
    }

    if (inFlight && Number.isFinite(updated) && mins(now - updated) > thresholds.stuckProcessingMinutes) {
      push("stuck-worker", SEVERITY.WARNING, {
        category: "worker",
        jobId: j.id,
        lastKnownState: `status=${j.status} unchanged for ${Math.round(mins(now - updated))}m lease_owner=${j.lease_owner ?? "none"}`,
        suggestedAction: "Inspect the owning worker run; if dead, watchdog reclaim will recover the job after lease expiry.",
        fingerprint: `stuck:${j.id}:${j.status}`,
      });
    }

    const hb = parseTs(j.worker_heartbeat_at ?? j.updated_at);
    if (inFlight && (!Number.isFinite(hb) || mins(now - hb) > thresholds.workerHeartbeatStaleMinutes)) {
      push("stale-worker-heartbeat", SEVERITY.WARNING, {
        category: "worker-heartbeat",
        jobId: j.id,
        lastKnownState: `status=${j.status} last heartbeat=${j.worker_heartbeat_at ?? j.updated_at ?? "none"}`,
        suggestedAction: "Check the worker run for crash/hang; recovery is via lease expiry + watchdog reclaim (B3).",
        fingerprint: `stale-worker-hb:${j.id}`,
      });
    }

    if (j.status === "failed" && Number(j.attempts ?? 0) >= thresholds.repeatedFailureAttempts) {
      push("repeated-transient-failures", SEVERITY.WARNING, {
        category: "retry",
        jobId: j.id,
        lastKnownState: `status=failed attempts=${j.attempts}/${j.max_attempts} last_error=${String(j.last_error ?? "").slice(0, 160)}`,
        suggestedAction: "Review last_error/execution_history; transient retries continue with backoff until max_attempts, then dead-letter.",
        fingerprint: `repeated-failures:${j.id}:${j.attempts}`,
      });
    }

    if (j.status === "quarantined") {
      push("job-quarantined", SEVERITY.CRITICAL, {
        category: "quarantine",
        jobId: j.id,
        lastKnownState: `permanent failure: ${String(j.last_error ?? "").slice(0, 160)}`,
        suggestedAction: "Owner review required: fix the permanent cause (auth/identity/paused/gate_hold/validation/authenticity), then reset the job explicitly. Never auto-retry.",
        fingerprint: `quarantined:${j.id}`,
      });
    }

    if (j.status === "dead_letter") {
      push("job-dead-letter", SEVERITY.CRITICAL, {
        category: "dead-letter",
        jobId: j.id,
        lastKnownState: `attempts exhausted (${j.attempts}/${j.max_attempts}): ${String(j.last_error ?? "").slice(0, 160)}`,
        suggestedAction: "Investigate execution_history, fix root cause, then explicitly reset attempts/next_attempt_at for a controlled re-run.",
        fingerprint: `dead-letter:${j.id}`,
      });
    }

    // D. Publishing health (read-only signals from the queue row)
    if (j.status === "publishing" && Number.isFinite(updated) && mins(now - updated) > thresholds.stuckProcessingMinutes) {
      push("publishing-verification-failure", SEVERITY.CRITICAL, {
        category: "publishing",
        jobId: j.id,
        lastKnownState: `stuck in publishing for ${Math.round(mins(now - updated))}m (publication_id=${j.publication_id ?? "none"})`,
        suggestedAction: "Verify publication state by readback BEFORE any retry; uncertain outcomes must not be blindly re-published (B3 decideUncertainRetry).",
        fingerprint: `publishing-stuck:${j.id}`,
      });
    }
    if (String(j.last_error ?? "").toLowerCase().includes("uncertain")) {
      push("uncertain-publication-outcome", SEVERITY.WARNING, {
        category: "publishing",
        jobId: j.id,
        lastKnownState: String(j.last_error).slice(0, 160),
        suggestedAction: "Verify publication presence by readback; hold retry until verified absent (B3).",
        fingerprint: `uncertain-pub:${j.id}`,
      });
    }
  }

  // Duplicate/unexpected creation signal: >1 row per date is
  // impossible under UNIQUE(kolkata_date); surface it if seen.
  const byDate = new Map();
  for (const j of jobs) {
    const d = String(j.kolkata_date);
    byDate.set(d, (byDate.get(d) ?? 0) + 1);
  }
  for (const [date, count] of byDate) {
    if (count > 1) {
      push("duplicate-job-creation", SEVERITY.CRITICAL, {
        category: "scheduler",
        kolkataDate: date,
        lastKnownState: `${count} queue rows for ${date} (UNIQUE constraint violated?)`,
        suggestedAction: "Stop dispatching; investigate enqueue paths immediately — exactly one job per date is a hard invariant.",
        fingerprint: `duplicate-jobs:${date}`,
      });
    }
  }

  // Summary metrics (queue health snapshot)
  const summary = {
    totalJobs: jobs.length,
    pending: jobs.filter((j) => j.status === "pending").length,
    failed: jobs.filter((j) => j.status === "failed").length,
    inFlight: jobs.filter((j) => ["planning", "planned", "rendering", "publishing"].includes(j.status)).length,
    quarantined: jobs.filter((j) => j.status === "quarantined").length,
    deadLetter: jobs.filter((j) => j.status === "dead_letter").length,
    published: jobs.filter((j) => j.status === "published").length,
    expiredLeases: jobs.filter((j) => ["planning", "planned", "rendering", "publishing"].includes(j.status) && parseTs(j.lease_expires_at) < now).length,
    lastSuccessfulJobAt: jobs.filter((j) => j.status === "published").reduce((acc, j) => {
      const t = parseTs(j.updated_at);
      return Number.isFinite(t) && (acc === null || t > acc) ? t : acc;
    }, null),
  };

  return { incidents, summary, evaluatedAt: nowIso };
}

// ------------------------------------------------------------------
// Alert dedup + cooldown
// ------------------------------------------------------------------
export function applyDedup(incidents, seen = {}, nowIso, thresholds = THRESHOLDS) {
  const now = new Date(nowIso).getTime();
  const cooldownMs = thresholds.alertCooldownMinutes * 60000;
  const deliverable = [];
  const suppressed = [];
  const nextSeen = { ...seen };
  for (const inc of incidents) {
    const key = inc.fingerprint;
    const last = parseTs(seen[key]);
    // Suppress repeats inside cooldown EXCEPT a critical incident
    // whose fingerprint is new (never suppress a new critical).
    if (Number.isFinite(last) && now - last < cooldownMs && seen[`${key}:critical`] !== "sent") {
      suppressed.push(inc);
      continue;
    }
    if (Number.isFinite(last) && now - last < cooldownMs && inc.severity === SEVERITY.CRITICAL && seen[`${key}:critical`] === "sent") {
      suppressed.push(inc);
      continue;
    }
    deliverable.push(inc);
    nextSeen[key] = nowIso;
    if (inc.severity === SEVERITY.CRITICAL) nextSeen[`${key}:critical`] = "sent";
  }
  return { deliverable, suppressed, nextSeen };
}

// Recovery notifications: incidents present last run, absent now.
export function recoveryNotifications(previousFingerprints, currentIncidents) {
  const current = new Set(currentIncidents.map((i) => i.fingerprint));
  return [...previousFingerprints].filter((fp) => !current.has(fp)).map((fp) => ({
    type: "recovered",
    severity: SEVERITY.INFO,
    fingerprint: fp,
    category: "recovery",
    suggestedAction: "Incident cleared; no action required.",
  }));
}

// ------------------------------------------------------------------
// Alert delivery (rehearsal-safe sink)
// ------------------------------------------------------------------
export async function deliverAlerts(incidents, { sinkUrl = "", execute = false, token = "", fetchImpl = fetch, secrets = [], timeoutMs = 15000 } = {}) {
  const secretValues = secrets.filter(Boolean);
  const clean = incidents.map((i) => JSON.parse(redact(JSON.stringify(i), secretValues)));
  if (!clean.length) return { delivered: 0, outcome: "no-alerts" };
  if (!execute || !sinkUrl) {
    return { delivered: 0, outcome: "dry-run", wouldDeliver: clean.length, payloadPreview: clean.slice(0, 3) };
  }
  try {
    const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetchImpl(sinkUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ source: "noor-phase-b4-monitor", project: REHEARSAL_REF, alerts: clean }),
      signal,
    });
    if (res.status === 401 || res.status === 403) return { delivered: 0, outcome: "auth-failed", httpStatus: res.status };
    if (res.status < 200 || res.status >= 300) return { delivered: 0, outcome: "delivery-failed", httpStatus: res.status };
    return { delivered: clean.length, outcome: "delivered", httpStatus: res.status };
  } catch (e) {
    const isTimeout = /timeout|abort/i.test(String(e?.message || e));
    return { delivered: 0, outcome: isTimeout ? "timeout" : "delivery-failed", error: redact(String(e?.message || e), secretValues).slice(0, 300) };
  }
}

// ------------------------------------------------------------------
// Monitor-down incident (monitoring must fail loud, never silent-ok)
// ------------------------------------------------------------------
export function monitorDownIncident(err, nowIso) {
  return {
    type: "monitor-down",
    severity: SEVERITY.CRITICAL,
    kolkataDate: null,
    jobId: null,
    category: "monitoring",
    lastKnownState: `monitoring evaluation/delivery failed: ${String(err?.message || err).slice(0, 300)}`,
    detectedAt: nowIso,
    suggestedAction: "Restore monitoring access (rehearsal identity/token) immediately; queue state is UNKNOWN until monitoring recovers — do not assume health.",
    fingerprint: "monitor-down",
  };
}

// ------------------------------------------------------------------
// Snapshot read (rehearsal DB, read-only) + full monitor run
// ------------------------------------------------------------------
export const SNAPSHOT_SQL = `
SELECT id, kolkata_date, idempotency_key, status, attempts, max_attempts,
       lease_owner, lease_expires_at, publication_id, last_error,
       execution_history, created_at, updated_at,
       updated_at AS worker_heartbeat_at
FROM public.daily_content_jobs
ORDER BY kolkata_date DESC
LIMIT 50;`;

export async function runMonitor({
  secrets = {}, fetchImpl = fetch, sinkUrl = "", sinkToken = "", execute = false,
  seen = {}, previousFingerprints = [], thresholds = THRESHOLDS,
  nowImpl = () => new Date(), logImpl = () => {},
} = {}) {
  const secretValues = Object.values(secrets).filter(Boolean);
  const log = (...a) => { try { logImpl(...a.map((x) => redact(String(x), secretValues))); } catch { /* never break monitoring on logging */ } };
  const nowIso = nowImpl().toISOString();

  const fetchJson = async (url, init = {}) => {
    const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined;
    const res = await fetchImpl(url, { ...init, signal });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { _raw: text.slice(0, 300) }; }
    return { code: res.status, body: parsed };
  };

  try {
    const token = secrets.SUPABASE_ACCESS_TOKEN || "";
    if (!token) throw new MonitorError("auth-failed", "SUPABASE_ACCESS_TOKEN is not set.");

    // Identity first (fail closed before any read).
    const identity = await fetchJson(PROJECT_URL, { headers: { Authorization: `Bearer ${token}` } });
    const ref = identity.body?.ref;
    if (identity.code !== 200 || ref !== REHEARSAL_REF) {
      throw new MonitorError("identity-failed", `Management API ref=${ref ?? "unknown"} HTTP ${identity.code}${ref === PRODUCTION_REF ? " (PRODUCTION ref — refusing)" : ""}.`);
    }

    const read = await fetchJson(SQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: SNAPSHOT_SQL }),
    });
    if (read.code !== 200 && read.code !== 201) throw new MonitorError("snapshot-failed", `snapshot read HTTP ${read.code}: ${JSON.stringify(read.body).slice(0, 300)}`);
    if (!Array.isArray(read.body)) throw new MonitorError("snapshot-failed", "unexpected snapshot response shape");

    const jobs = read.body;
    const todayKolkataDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(nowImpl());
    const todayJob = jobs.find((j) => String(j.kolkata_date) === todayKolkataDate) ?? null;
    // Scheduler window reference: today's job creation (or window start proxy).
    const windowStart = todayJob ? parseTs(todayJob.created_at) : NaN;
    const minutesSinceSchedulerWindowStart = Number.isFinite(windowStart) ? mins(new Date(nowIso).getTime() - windowStart) : null;
    const lastSchedulerHeartbeatAt = jobs.reduce((acc, j) => {
      const t = parseTs(j.created_at);
      return Number.isFinite(t) && (acc === null || t > acc) ? j.created_at : acc;
    }, null);

    const { incidents, summary } = evaluateHealth({
      jobs, todayKolkataDate, minutesSinceSchedulerWindowStart, lastSchedulerHeartbeatAt,
    }, nowIso, thresholds);

    const { deliverable, suppressed, nextSeen } = applyDedup(incidents, seen, nowIso, thresholds);
    const recoveries = recoveryNotifications(previousFingerprints, incidents);
    const delivery = await deliverAlerts([...deliverable, ...recoveries], {
      sinkUrl, execute, token: sinkToken, fetchImpl, secrets: secretValues,
    });

    // A critical alert that could not be delivered is itself an incident.
    const criticalUndelivered = deliverable.some((i) => i.severity === SEVERITY.CRITICAL) && delivery.delivered === 0 && delivery.outcome !== "dry-run";
    const result = {
      ok: incidents.length === 0,
      evaluatedAt: nowIso,
      todayKolkataDate,
      summary,
      incidents,
      deliverableCount: deliverable.length,
      suppressedCount: suppressed.length,
      recoveries,
      delivery,
      nextSeen,
      currentFingerprints: incidents.map((i) => i.fingerprint),
      ...(criticalUndelivered ? { monitorAlert: "critical alerts generated but NOT delivered — treat as monitor-down" } : {}),
    };
    log(`MONITOR: incidents=${incidents.length} deliverable=${deliverable.length} suppressed=${suppressed.length} delivery=${delivery.outcome}`);
    return result;
  } catch (err) {
    // Fail loud: monitoring failure is a critical incident, never ok.
    const incident = monitorDownIncident(err, nowIso);
    const delivery = await deliverAlerts([incident], { sinkUrl, execute, token: sinkToken, fetchImpl, secrets: secretValues }).catch(() => ({ delivered: 0, outcome: "delivery-failed" }));
    return {
      ok: false,
      evaluatedAt: nowIso,
      summary: null,
      incidents: [incident],
      deliverableCount: 1,
      suppressedCount: 0,
      recoveries: [],
      delivery,
      nextSeen: seen,
      currentFingerprints: ["monitor-down"],
      error: redact(String(err?.message || err), secretValues),
    };
  }
}

// ------------------------------------------------------------------ CLI
async function main() {
  const args = process.argv.slice(2);
  const get = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const result = await runMonitor({
    secrets: {
      SUPABASE_ACCESS_TOKEN: process.env.SUPABASE_ACCESS_TOKEN || "",
    },
    sinkUrl: process.env.ALERT_SINK_URL || "",
    sinkToken: process.env.ALERT_SINK_TOKEN || "",
    execute: args.includes("--execute"),
    logImpl: (...a) => console.log(...a),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(redact(`FATAL: ${e.message}`, [process.env.SUPABASE_ACCESS_TOKEN || ""])); process.exit(1); });
}
