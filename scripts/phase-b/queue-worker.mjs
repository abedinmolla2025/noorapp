// Phase B (rehearsal only) — queue-consuming worker.
//
// Claims ONE eligible job from public.daily_content_jobs on the
// ISOLATED rehearsal Supabase project (cazdbxxffvdnsdatjsrx) via the
// Phase A `claim_daily_job` RPC, then drives the EXISTING rehearsal
// split-flow pipeline (plan_only -> poster workflow -> publish_planned
// inside the poster workflow) without rewriting any Hadith selection,
// validation, poster rendering, QC or publishing logic.
//
// Safety (fail-closed, by construction):
//   - REHEARSAL_URL is hardcoded to the rehearsal project. The
//     production ref appears nowhere in this file.
//   - Management-API identity assertion runs before any SQL; a
//     mismatch aborts before touching the database.
//   - The worker refuses to process a job whose kolkata_date is not
//     "today" (Asia/Kolkata): the edge function always acts on
//     today's row, so a backfill date would target the wrong day.
//   - Publication idempotency is owned by the edge function
//     (deduped/planned responses); the worker only records queue
//     state. It never writes daily_content_publications directly.
//   - No Facebook calls, no production secrets, no production URL.
//
// Job lifecycle mapping (queue status <-> pipeline):
//   claim            -> status='planning' (set by claim_daily_job)
//   plan_only ok     -> status='planned', publication_id recorded
//   poster dispatched-> status='rendering'
//   publish verified -> status='published'
//   transient fail   -> status='failed', next_attempt_at = now +
//                       backoff(attempts), last_error recorded
//   permanent fail   -> status='quarantined' (validation/authenticity
//                       failures are never retried as transient)
//   attempts exhausted -> status='dead_letter'
//
// Dispatch authentication / idempotency (B2 design, implemented in
// scripts/phase-b/dispatch.mjs + the workflow):
//   - The queue row is the source of truth. A job is executed only
//     after claim_daily_job returns it under a lease.
//   - pg_cron/pg_net dispatch carries (job_id, kolkata_date,
//     idempotency_key) and is verified by re-reading the queue row:
//     a dispatch is accepted only if the row exists, is leased to
//     the expected worker, and attempts < max_attempts.
//   - Duplicate dispatches are harmless: SKIP LOCKED claim means a
//     second worker gets zero rows for the same job; plan_only
//     dedupes on the publication side.
//
// Retry / lease recovery (B3, scripts/phase-b/retry-policy.mjs):
//   - Transient -> 'failed' + backoff 60s*2^(n-1) capped 1920s.
//   - Permanent (auth/identity/paused/gate_hold/validation/
//     authenticity) -> 'quarantined', never transient-retried.
//   - attempts >= max_attempts -> 'dead_letter' with history.
//   - execution_history records every attempt/outcome (bounded).
//   - Stale-worker protection: the lease is re-verified before
//     EVERY pipeline step and immediately before dispatching the
//     poster workflow; every UPDATE is lease-owner-guarded AND
//     lease-unexpired-guarded. A worker that lost its lease can
//     transition nothing and dispatch nothing.
//   - Lease renewal helper extends long-running jobs (guarded).
//   - Watchdog reclaim (reclaim_expired_daily_jobs) returns
//     expired-lease jobs to 'pending' under the SAME job identity.

import { execFileSync } from "node:child_process";
import {
  decideFailure, appendHistory, buildFailureUpdateSql,
  buildLeaseCheckSql, buildLeaseRenewSql, buildTransitionSql,
  RECLAIM_FUNCTION_SQL, WATCHDOG_FUNCTION_SQL,
} from "./retry-policy.mjs";

const REHEARSAL_REF = "cazdbxxffvdnsdatjsrx";
const REHEARSAL_URL = `https://${REHEARSAL_REF}.supabase.co`;
const SQL_URL = `https://api.supabase.com/v1/projects/${REHEARSAL_REF}/database/query`;
const FN_URL = `${REHEARSAL_URL}/functions/v1/daily-content`;

const {
  SUPABASE_ACCESS_TOKEN = "",
  REHEARSAL_CRON_SECRET = "",
  WORKER_ID = "phase-b-worker-1",
  DRY_RUN = "false",
  EXPECTED_JOB_ID = "",
  EXPECTED_KOLKATA_DATE = "",
} = process.env;

const dryRun = DRY_RUN === "true";
// Redact secret values from every log line (B2 requirement).
function redact(text) {
  let out = String(text ?? "");
  for (const s of [SUPABASE_ACCESS_TOKEN, REHEARSAL_CRON_SECRET]) {
    if (s) out = out.split(s).join("[REDACTED]");
  }
  return out;
}
const log = (...a) => console.log(...a.map((x) => redact(String(x))));

function requireEnv() {
  if (!SUPABASE_ACCESS_TOKEN) throw new Error("SUPABASE_ACCESS_TOKEN is not set.");
  if (!REHEARSAL_CRON_SECRET) throw new Error("REHEARSAL_CRON_SECRET is not set.");
}

async function httpJson(method, url, token, body) {
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { _raw: text.slice(0, 300) }; }
  return { code: res.status, body: parsed };
}

async function sql(query, label) {
  const { code, body } = await httpJson("POST", SQL_URL, SUPABASE_ACCESS_TOKEN, { query });
  log(`--- ${label} --- HTTP ${code}`);
  if (code !== 200 && code !== 201) {
    throw new Error(`SQL failed (${label}): ${JSON.stringify(body).slice(0, 500)}`);
  }
  if (!Array.isArray(body)) throw new Error(`Unexpected SQL response shape (${label}).`);
  return body;
}

const esc = (v) => String(v).replace(/'/g, "''");

async function assertIdentity() {
  const { code, body } = await httpJson("GET", `https://api.supabase.com/v1/projects/${REHEARSAL_REF}`, SUPABASE_ACCESS_TOKEN);
  if (code !== 200 || body?.ref !== REHEARSAL_REF) {
    throw new Error(`IDENTITY FAIL: Management API ref=${body?.ref ?? "unknown"} (HTTP ${code}). Aborting before any SQL.`);
  }
  log(`IDENTITY OK: ref=${body.ref} name=${body.name ?? ""}`);
}

function kolkataToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// Exponential backoff with cap; attempts is 1-based after claim.
export function backoffSeconds(attempts) {
  const exp = Math.min(2 ** Math.max(0, attempts - 1), 32); // 1,2,4,8,16,32 min steps
  return exp * 60;
}

export function classifyError(message) {
  const m = String(message || "").toLowerCase();
  // Permanent: content validation / Islamic authenticity / auth — never
  // retried as transient (owner rule, Phase B §3).
  if (/(quarantin|authentic|validation|hadith.*invalid|invalid.*hadith|unauthor|401|403|paused|gate_hold)/.test(m)) return "permanent";
  return "transient";
}

// B3: verify THIS worker still owns an unexpired lease on the job.
// Returns the row when valid; throws a lease-lost error otherwise.
// Called before every pipeline step so a stale worker stops before
// it can affect content or publication.
async function assertLeaseHeld(jobId) {
  const rows = await sql(buildLeaseCheckSql({ jobId, workerId: WORKER_ID }), "verify lease held (stale-worker guard)");
  if (!rows.length) {
    throw new Error(`lease lost for job ${jobId}: worker ${WORKER_ID} no longer owns an unexpired lease; aborting before any further step (stale-worker protection)`);
  }
  return rows[0];
}

// B3: extend the lease for long-running work (owner+expiry guarded).
async function renewLease(jobId, leaseMinutes = 15) {
  const rows = await sql(buildLeaseRenewSql({ jobId, workerId: WORKER_ID, leaseMinutes }), "renew lease");
  if (!rows.length) {
    throw new Error(`lease renewal refused for job ${jobId}: lease lost or expired (stale-worker protection)`);
  }
  log(`LEASE RENEWED: job=${jobId} until=${rows[0].lease_expires_at}`);
  return rows[0];
}

async function updateJob(jobId, sets, label) {
  const setSql = Object.entries(sets).map(([k, v]) => `${k} = ${v}`).join(", ");
  // B3: also require an unexpired lease — an expired-but-not-yet-
  // reclaimed lease must not allow transitions either.
  return sql(`UPDATE public.daily_content_jobs SET ${setSql}, updated_at = now() WHERE id = '${esc(jobId)}' AND lease_owner = '${esc(WORKER_ID)}' AND lease_expires_at > now() RETURNING id, status, attempts;`, label);
}

// B3 failure handling: classify -> quarantine / dead-letter / failed
// with backoff; appends to execution_history. NOTE: failure updates
// intentionally do NOT require lease_expires_at > now() — recording
// a failure for a just-expired (not yet reclaimed) lease is safe and
// prevents stuck jobs; the lease_owner guard still prevents a stale
// worker from touching a job that was reclaimed by someone else.
async function markFailed(job, errMsg) {
  const decision = decideFailure(job, errMsg, new Date().toISOString());
  const history = appendHistory(job.execution_history, [decision.entry]);
  const rows = await sql(buildFailureUpdateSql({ jobId: job.id, workerId: WORKER_ID, decision, history }), `record failure -> ${decision.outcome}`);
  if (!rows.length) {
    log(`FAILURE RECORD REFUSED for job ${job.id}: lease no longer owned by ${WORKER_ID} (stale worker; job was reclaimed — new owner handles it)`);
    return;
  }
  log(`JOB ${decision.outcome.toUpperCase()}: ${job.id} — ${decision.reason}`);
}

async function callPlanOnly() {
  const res = await fetch(FN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${REHEARSAL_CRON_SECRET}` },
    body: JSON.stringify({ plan_only: true }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { _raw: text.slice(0, 300) }; }
  return { code: res.status, body };
}

function gh(args) {
  // GITHUB_TOKEN is provided by Actions (permissions: actions: write).
  // Never log args that could contain secrets — these are fixed strings.
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function main() {
  requireEnv();
  await assertIdentity();

  // Ensure the queue exists (idempotent; rehearsal only). Mirrors the
  // Phase A rehearsal migration so the worker is self-contained.
  log("Ensuring rehearsal queue schema (idempotent)...");
  await sql(`
    CREATE TABLE IF NOT EXISTS public.daily_content_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kolkata_date date NOT NULL UNIQUE,
      publication_id uuid,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','planning','planned','rendering','publishing','published','failed','quarantined','dead_letter')),
      idempotency_key text NOT NULL UNIQUE,
      attempts int NOT NULL DEFAULT 0,
      max_attempts int NOT NULL DEFAULT 6,
      lease_owner text,
      lease_expires_at timestamptz,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      last_error text,
      enqueued_by text NOT NULL DEFAULT 'pg_cron' CHECK (enqueued_by IN ('pg_cron','watchdog','github_schedule','manual','heal')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_daily_jobs_due ON public.daily_content_jobs (status, next_attempt_at) WHERE status IN ('pending','failed');
    CREATE INDEX IF NOT EXISTS idx_daily_jobs_lease ON public.daily_content_jobs (lease_expires_at) WHERE status IN ('planning','rendering','publishing');
    ALTER TABLE public.daily_content_jobs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.daily_content_jobs ADD COLUMN IF NOT EXISTS execution_history jsonb NOT NULL DEFAULT '[]'::jsonb;
  `, "ensure queue table/indexes/RLS");
  await sql(`
    CREATE OR REPLACE FUNCTION public.claim_daily_job(p_worker text, p_lease_minutes int DEFAULT 15, p_limit int DEFAULT 1)
    RETURNS SETOF public.daily_content_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
    BEGIN
      RETURN QUERY
      UPDATE public.daily_content_jobs j
      SET status = 'planning', lease_owner = p_worker,
          lease_expires_at = now() + make_interval(mins => p_lease_minutes),
          attempts = j.attempts + 1, updated_at = now()
      WHERE j.id IN (
        SELECT id FROM public.daily_content_jobs
        WHERE (status = 'pending' OR status = 'failed')
          AND next_attempt_at <= now() AND attempts < max_attempts
        ORDER BY kolkata_date FOR UPDATE SKIP LOCKED LIMIT p_limit)
      RETURNING j.*;
    END; $$;
  `, "ensure claim_daily_job");
  // B3: watchdog reclaim + catch-up (idempotent definitions).
  await sql(RECLAIM_FUNCTION_SQL, "ensure reclaim_expired_daily_jobs");
  await sql(WATCHDOG_FUNCTION_SQL, "ensure run_daily_watchdog");

  const claimed = await sql(`SELECT * FROM public.claim_daily_job('${esc(WORKER_ID)}', 15, 1);`, "claim one job");
  if (!claimed.length) {
    if (EXPECTED_JOB_ID) {
      // B2: a targeted dispatch MUST claim its intended job. No row
      // means another worker won (duplicate-safe) or the job is not
      // eligible — reported explicitly, never silently processed.
      throw new Error(`targeted dispatch: expected job ${EXPECTED_JOB_ID} was not claimed (already leased/done or not eligible)`);
    }
    log("NO JOB: queue has no eligible job right now. Worker exits cleanly (no-op).");
    return;
  }
  const job = claimed[0];
  log(`CLAIMED: id=${job.id} kolkata_date=${job.kolkata_date} status=${job.status} attempts=${job.attempts}/${job.max_attempts} lease_owner=${job.lease_owner}`);

  // B2 binding: when dispatched for a specific job, the claimed row
  // MUST be that job and that Kolkata date — otherwise fail closed
  // (release the lease, process nothing).
  if (EXPECTED_JOB_ID && String(job.id) !== EXPECTED_JOB_ID) {
    await updateJob(job.id, { status: "'pending'", lease_owner: "NULL", lease_expires_at: "NULL", attempts: `${Math.max(0, Number(job.attempts) - 1)}` }, "release wrong-job claim (targeted dispatch mismatch)");
    throw new Error(`targeted dispatch mismatch: claimed ${job.id} but expected ${EXPECTED_JOB_ID}; released lease, nothing processed`);
  }
  if (EXPECTED_KOLKATA_DATE && String(job.kolkata_date) !== EXPECTED_KOLKATA_DATE) {
    await updateJob(job.id, { status: "'pending'", lease_owner: "NULL", lease_expires_at: "NULL", attempts: `${Math.max(0, Number(job.attempts) - 1)}` }, "release wrong-date claim (targeted dispatch mismatch)");
    throw new Error(`targeted dispatch mismatch: claimed date ${job.kolkata_date} but expected ${EXPECTED_KOLKATA_DATE}; released lease, nothing processed`);
  }

  const today = kolkataToday();
  try {
    // B3 stale-worker guard #1: lease must still be ours before
    // anything else happens.
    await assertLeaseHeld(job.id);

    if (String(job.kolkata_date) !== today) {
      throw new Error(`job kolkata_date ${job.kolkata_date} != today ${today}; refusing to process a non-today job (edge function acts on today only)`);
    }

    if (dryRun) {
      log("DRY_RUN: claim + identity verified; pipeline NOT executed, no writes beyond the claim lease.");
      await updateJob(job.id, { status: "'pending'", lease_owner: "NULL", lease_expires_at: "NULL", attempts: `${Math.max(0, Number(job.attempts) - 1)}` }, "release claim (dry run)");
      log("DRY RUN complete.");
      return;
    }

    // Step 1 (existing pipeline): plan_only.
    await assertLeaseHeld(job.id);
    const plan = await callPlanOnly();
    log(`plan_only HTTP ${plan.code}: ${JSON.stringify(plan.body).slice(0, 1500)}`);
    if (plan.code === 401 || plan.code === 403) throw new Error(`plan_only unauthorized (HTTP ${plan.code})`);
    if (plan.code !== 200) throw new Error(`plan_only failed (HTTP ${plan.code}): ${JSON.stringify(plan.body).slice(0, 300)}`);
    if (plan.body?.reason === "paused") throw new Error("rehearsal paused (settings enabled=false) — permanent hold, owner action required");

    const publicationId = plan.body?.publication_id ?? null;
    if (plan.body?.planned === true || plan.body?.deduped === true) {
      // B3 stale-worker guard #2: re-verify lease, then transition
      // via the expiry-guarded builder (0 rows => lease lost).
      await assertLeaseHeld(job.id);
      const plannedHistory = appendHistory(job.execution_history, [{ at: new Date().toISOString(), attempt: Number(job.attempts), event: "planned", publication_id: publicationId }]);
      const plannedRows = await sql(buildTransitionSql({
        jobId: job.id, workerId: WORKER_ID, status: "planned", history: plannedHistory,
        extraSets: `publication_id = ${publicationId ? `'${esc(publicationId)}'` : "publication_id"}, last_error = NULL`,
      }), "mark planned");
      if (!plannedRows.length) throw new Error(`lease lost before 'planned' transition for job ${job.id} (stale-worker protection); nothing further will run`);
    } else {
      throw new Error(`unexpected plan_only response: ${JSON.stringify(plan.body).slice(0, 300)}`);
    }

    // Step 2 (existing pipeline): poster workflow renders, finalizes
    // via set_poster, and calls publish_planned itself. Dispatch it
    // with the existing rehearsal inputs; never render here.
    // B3 stale-worker guard #3 (critical): the lease MUST still be
    // ours immediately before dispatching publication-affecting
    // work. A stale worker never reaches this dispatch.
    await assertLeaseHeld(job.id);
    await renewLease(job.id, 15);
    const renderingRows = await updateJob(job.id, { status: "'rendering'" }, "mark rendering");
    if (!renderingRows.length) throw new Error(`lease lost before poster dispatch for job ${job.id} (stale-worker protection); poster NOT dispatched`);
    gh([
      "api", "--method", "POST",
      "/repos/abedinmolla2025/noorapp/actions/workflows/phase-e-poster-generate-rehearsal.yml/dispatches",
      "-f", "ref=main",
      "-f", "inputs[confirm]=true",
      "-f", `inputs[kolkata_date]=${job.kolkata_date}`,
      "-f", "inputs[formats]=portrait,square",
      "-f", "inputs[layout]=c",
      "-f", "inputs[compare]=false",
    ]);
    log("Poster workflow dispatched (existing rehearsal workflow; it publishes via publish_planned on success).");
    log("NOTE: publish verification is owned by the poster workflow + B4 monitoring; this worker records 'rendering' and exits. The queue watchdog/reclaim covers a crashed poster run via lease expiry.");
  } catch (err) {
    log(`ERROR processing job ${job.id}: ${err.message}`);
    try { await markFailed(job, err.message); }
    catch (e2) { log(`ERROR recording failure state: ${e2.message}`); }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
});
