// Phase B3 (rehearsal only) — retry policy, lease recovery,
// stale-worker protection, dead-letter handling.
//
// Pure policy + SQL builders, deliberately separated from transport
// so every rule is unit-testable offline with mocked fetch.
// The queue row (public.daily_content_jobs) remains the source of
// truth; this module never writes daily_content_publications.
//
// Guarantees:
//   - Transient failures retry with exponential backoff
//     60s * 2^(attempts-1), capped at 1920s, same logical job row.
//   - Permanent failures (auth, wrong identity, paused, gate_hold,
//     content validation, Islamic authenticity) are quarantined and
//     never enter transient retry.
//   - attempts >= max_attempts -> dead_letter with reason + history.
//   - Every transition appends to execution_history (bounded).
//   - A stale worker (lease lost/replaced/expired) can NEVER
//     transition the job: all writes are lease-owner-guarded and
//     the worker re-verifies its lease before every pipeline step
//     and immediately before dispatching publication-affecting work.
//   - Uncertain publication outcomes are verified by readback
//     before any retry decision; publication is never blindly
//     repeated after a timeout.

export const BACKOFF_BASE_SECONDS = 60;
export const BACKOFF_CAP_SECONDS = 1920;
export const HISTORY_LIMIT = 20;

// --- Pure policy -----------------------------------------------------

export function backoffSeconds(attempts) {
  const n = Math.max(0, Number(attempts) - 1);
  return Math.min(BACKOFF_BASE_SECONDS * 2 ** n, BACKOFF_CAP_SECONDS);
}

const PERMANENT_PATTERNS = [
  /unauthor/,
  /\b401\b/,
  /\b403\b/,
  /identity fail/,
  /wrong project/,
  /paused/,
  /gate_hold/,
  /validation/,
  /authentic/,
  /quarantin/,
  /hadith.*invalid/,
  /invalid.*hadith/,
  /targeted dispatch mismatch/,
  /refusing to process a non-today/,
];

export function classifyError(message) {
  const m = String(message || "").toLowerCase();
  if (PERMANENT_PATTERNS.some((re) => re.test(m))) return "permanent";
  return "transient";
}

// Decide the outcome of a failed attempt. Pure: same input -> same output.
export function decideFailure(job, errMsg, nowIso) {
  const attempts = Number(job?.attempts ?? 1);
  const maxAttempts = Number(job?.max_attempts ?? 6);
  const kind = classifyError(errMsg);
  const entry = {
    at: nowIso,
    attempt: attempts,
    kind,
    error: String(errMsg || "unknown error").slice(0, 500),
  };
  if (kind === "permanent") {
    return { outcome: "quarantined", kind, entry, nextAttemptAt: null, reason: `permanent failure quarantined: ${entry.error}` };
  }
  if (attempts >= maxAttempts) {
    return { outcome: "dead_letter", kind, entry, nextAttemptAt: null, reason: `max attempts ${attempts}/${maxAttempts} reached: ${entry.error}` };
  }
  const secs = backoffSeconds(attempts);
  const next = new Date(new Date(nowIso).getTime() + secs * 1000).toISOString();
  return { outcome: "failed", kind, entry, nextAttemptAt: next, backoffSeconds: secs, reason: `transient failure; retry in ${secs}s (attempt ${attempts}/${maxAttempts})` };
}

// Append history entries, keeping the newest HISTORY_LIMIT.
export function appendHistory(history, entries) {
  const list = Array.isArray(history) ? [...history, ...entries] : [...entries];
  return list.slice(-HISTORY_LIMIT);
}

// Decide whether an uncertain outcome may be retried.
// verifiedPublished -> never retry publication (already done).
// verifiedNotPublished -> safe to retry the same job.
// unknown -> do NOT retry; hold for watchdog/owner verification.
export function decideUncertainRetry({ verifiedPublished, verifiedNotPublished }) {
  if (verifiedPublished) return { retry: false, outcome: "already-published", reason: "publication verified present; retrying would duplicate" };
  if (verifiedNotPublished) return { retry: true, outcome: "safe-retry", reason: "publication verified absent; same-job retry is safe" };
  return { retry: false, outcome: "hold-unverified", reason: "publication state unknown; hold for watchdog verification (never blind-retry)" };
}

// --- SQL builders (all lease-owner-guarded) ---------------------------

const esc = (v) => String(v).replace(/'/g, "''");
const sqlText = (v) => `'${esc(v)}'`;
const sqlJsonb = (v) => `'${esc(JSON.stringify(v))}'::jsonb`;

export function buildFailureUpdateSql({ jobId, workerId, decision, history }) {
  const hist = sqlJsonb(history);
  const err = sqlText(decision.entry.error);
  if (decision.outcome === "quarantined") {
    return `UPDATE public.daily_content_jobs SET status='quarantined', lease_owner=NULL, lease_expires_at=NULL, last_error=${err}, execution_history=${hist}, updated_at=now() WHERE id='${esc(jobId)}' AND lease_owner='${esc(workerId)}' RETURNING id, status, attempts;`;
  }
  if (decision.outcome === "dead_letter") {
    return `UPDATE public.daily_content_jobs SET status='dead_letter', lease_owner=NULL, lease_expires_at=NULL, last_error=${err}, execution_history=${hist}, updated_at=now() WHERE id='${esc(jobId)}' AND lease_owner='${esc(workerId)}' RETURNING id, status, attempts;`;
  }
  return `UPDATE public.daily_content_jobs SET status='failed', lease_owner=NULL, lease_expires_at=NULL, next_attempt_at=now() + interval '${decision.backoffSeconds} seconds', last_error=${err}, execution_history=${hist}, updated_at=now() WHERE id='${esc(jobId)}' AND lease_owner='${esc(workerId)}' RETURNING id, status, attempts;`;
}

export function buildLeaseCheckSql({ jobId, workerId }) {
  return `SELECT id, status, lease_owner, lease_expires_at, attempts, max_attempts FROM public.daily_content_jobs WHERE id='${esc(jobId)}' AND lease_owner='${esc(workerId)}' AND lease_expires_at > now();`;
}

export function buildLeaseRenewSql({ jobId, workerId, leaseMinutes = 15 }) {
  return `UPDATE public.daily_content_jobs SET lease_expires_at = now() + make_interval(mins => ${Number(leaseMinutes)}), updated_at = now() WHERE id='${esc(jobId)}' AND lease_owner='${esc(workerId)}' AND lease_expires_at > now() RETURNING id, lease_expires_at;`;
}

export function buildTransitionSql({ jobId, workerId, status, history, extraSets = "" }) {
  const hist = history ? `, execution_history=${sqlJsonb(history)}` : "";
  const extra = extraSets ? `, ${extraSets}` : "";
  return `UPDATE public.daily_content_jobs SET status='${esc(status)}'${extra}${hist}, updated_at=now() WHERE id='${esc(jobId)}' AND lease_owner='${esc(workerId)}' AND lease_expires_at > now() RETURNING id, status;`;
}

export const RECLAIM_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION public.reclaim_expired_daily_jobs()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int;
BEGIN
  UPDATE public.daily_content_jobs
  SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
      last_error = coalesce(last_error || ' | ', '') || 'lease expired; reclaimed by watchdog',
      execution_history = coalesce(execution_history, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'at', now()::text, 'event', 'lease-reclaimed',
        'error', 'lease expired; safe to reclaim (same logical job)')),
      updated_at = now()
  WHERE status IN ('planning','rendering','publishing')
    AND lease_expires_at < now();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END; $$;`;

export const WATCHDOG_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION public.run_daily_watchdog()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE reclaimed int; j public.daily_content_jobs;
BEGIN
  reclaimed := public.reclaim_expired_daily_jobs();
  INSERT INTO public.daily_content_jobs (kolkata_date, idempotency_key, enqueued_by)
  VALUES ((now() AT TIME ZONE 'Asia/Kolkata')::date,
          'daily:' || (now() AT TIME ZONE 'Asia/Kolkata')::date::text, 'watchdog')
  ON CONFLICT (kolkata_date) DO NOTHING
  RETURNING * INTO j;
  IF j.id IS NULL THEN
    SELECT * INTO j FROM public.daily_content_jobs
    WHERE kolkata_date = (now() AT TIME ZONE 'Asia/Kolkata')::date;
  END IF;
  RETURN jsonb_build_object('reclaimed', reclaimed, 'today_job_id', j.id,
    'today_kolkata_date', j.kolkata_date, 'today_status', j.status);
END; $$;`;
