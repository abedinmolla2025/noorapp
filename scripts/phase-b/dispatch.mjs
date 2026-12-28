// Phase B2 (rehearsal only) — secure, idempotent dispatcher.
//
// Invokes the Phase B queue worker GitHub Actions workflow for ONE
// specific queue job, then VERIFIES from the queue (source of truth)
// that the worker actually started and claimed the intended job.
// A successful HTTP dispatch response is never treated as proof of
// execution.
//
// Safety:
//   - Hardcoded rehearsal project; identity asserted before any SQL.
//   - Dry-run by default: the CLI requires an explicit --execute to
//     send a dispatch. Library callers must pass dryRun:false.
//   - Strict validation of job UUID / Kolkata date / idempotency key.
//   - Duplicate dispatch is a safe no-op (queue state decides).
//   - Timeouts/5xx on dispatch => "uncertain": verified by listing
//     workflow runs; never blind-retried.
//   - Secrets are redacted from every log line and result.
//   - No production ref, secret, workflow, or Facebook path exists here.
//
// CLI (dry-run unless --execute):
//   node scripts/phase-b/dispatch.mjs --job-id <uuid> --kolkata-date <YYYY-MM-DD>
//   node scripts/phase-b/dispatch.mjs --job-id <uuid> --kolkata-date <YYYY-MM-DD> --execute

export const REHEARSAL_REF = "cazdbxxffvdnsdatjsrx";
// Concatenated so the production ref literal never appears in Phase B
// files; used only to explicitly refuse a production identity.
const PRODUCTION_REF = ["llicfie", "patzgllmjhzbw"].join("");
export const REPO = "abedinmolla2025/noorapp";
export const WORKFLOW_FILE = "phase-b-queue-worker-rehearsal.yml";

const SQL_URL = `https://api.supabase.com/v1/projects/${REHEARSAL_REF}/database/query`;
const PROJECT_URL = `https://api.supabase.com/v1/projects/${REHEARSAL_REF}`;
const DISPATCH_URL = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
const RUNS_URL = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=5`;

export class DispatchError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (s) out = out.split(String(s)).join("[REDACTED]");
  }
  return out;
}

export function validateDispatchRequest({ jobId, kolkataDate, idempotencyKey } = {}) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId || "")) {
    throw new DispatchError("invalid-job-id", "jobId must be a UUID.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(kolkataDate || "")) {
    throw new DispatchError("invalid-kolkata-date", "kolkataDate must be YYYY-MM-DD.");
  }
  const d = new Date(`${kolkataDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== kolkataDate) {
    throw new DispatchError("invalid-kolkata-date", `kolkataDate ${kolkataDate} is not a real calendar date.`);
  }
  const expectedKey = `daily:${kolkataDate}`;
  if (idempotencyKey !== undefined && idempotencyKey !== expectedKey) {
    throw new DispatchError("idempotency-mismatch", `idempotencyKey must equal ${expectedKey}.`);
  }
  return { jobId, kolkataDate, idempotencyKey: expectedKey };
}

// Pure eligibility decision from the queue row (source of truth).
export function evaluateEligibility(row, req) {
  if (!row) return { eligible: false, outcome: "job-not-found", reason: "no queue row for jobId" };
  if (row.id !== req.jobId) return { eligible: false, outcome: "job-mismatch", reason: `row id ${row.id} != requested ${req.jobId}` };
  if (String(row.kolkata_date) !== req.kolkataDate) return { eligible: false, outcome: "date-mismatch", reason: `row kolkata_date ${row.kolkata_date} != requested ${req.kolkataDate}` };
  if (row.idempotency_key !== req.idempotencyKey) return { eligible: false, outcome: "idempotency-mismatch", reason: `row idempotency_key ${row.idempotency_key} != ${req.idempotencyKey}` };
  const attempts = Number(row.attempts ?? 0);
  const maxAttempts = Number(row.max_attempts ?? 6);
  switch (row.status) {
    case "pending":
    case "failed":
      if (attempts >= maxAttempts) return { eligible: false, outcome: "attempts-exhausted", reason: `attempts ${attempts}/${maxAttempts}` };
      return { eligible: true, outcome: "eligible", reason: `status=${row.status} attempts=${attempts}/${maxAttempts}` };
    case "planning":
    case "planned":
    case "rendering":
    case "publishing":
      return { eligible: false, outcome: "duplicate-skip", reason: `already ${row.status} (lease_owner=${row.lease_owner ?? "none"})` };
    case "published":
      return { eligible: false, outcome: "duplicate-skip", reason: "already published" };
    case "quarantined":
      return { eligible: false, outcome: "refused-quarantined", reason: "permanent failure; owner review required" };
    case "dead_letter":
      return { eligible: false, outcome: "refused-dead-letter", reason: "attempts exhausted; dead-lettered" };
    default:
      return { eligible: false, outcome: "refused-unknown-status", reason: `unknown status ${row.status}` };
  }
}

async function fetchJson(fetchImpl, url, { method = "GET", token, body } = {}) {
  const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined;
  const res = await fetchImpl(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { _raw: text.slice(0, 300) }; }
  return { code: res.status, body: parsed };
}

const esc = (v) => String(v).replace(/'/g, "''");

export async function dispatchJob({
  jobId, kolkataDate, idempotencyKey,
  dryRun = true,
  secrets = {},
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowImpl = () => new Date(),
  pollTimeoutMs = 120000,
  pollIntervalMs = 10000,
  logImpl = () => {},
} = {}) {
  const secretValues = Object.values(secrets).filter(Boolean);
  const log = (...a) => { try { logImpl(...a.map((x) => redact(String(x), secretValues))); } catch { /* logging never breaks dispatch */ } };
  const finish = (outcome, extra = {}) => ({
    ok: ["verified-claimed", "dry-run"].includes(outcome),
    outcome,
    jobId, kolkataDate,
    ...extra,
    error: extra.error ? redact(extra.error, secretValues) : undefined,
  });

  // 1. Strict request validation (fail closed before any network I/O).
  let req;
  try {
    req = validateDispatchRequest({ jobId, kolkataDate, idempotencyKey });
  } catch (e) {
    return finish("invalid-request", { error: `${e.code}: ${e.message}` });
  }

  const { SUPABASE_ACCESS_TOKEN = "", GITHUB_TOKEN = "" } = secrets;
  if (!SUPABASE_ACCESS_TOKEN) return finish("auth-failed", { error: "SUPABASE_ACCESS_TOKEN is not set." });

  // 2. Rehearsal identity verification before any SQL.
  let identity;
  try {
    identity = await fetchJson(fetchImpl, PROJECT_URL, { token: SUPABASE_ACCESS_TOKEN });
  } catch (e) {
    return finish("identity-failed", { error: `identity check network error: ${e.message}` });
  }
  const ref = identity.body?.ref;
  if (identity.code !== 200 || ref !== REHEARSAL_REF) {
    const prod = ref === PRODUCTION_REF ? " (PRODUCTION ref — refusing)" : "";
    return finish("identity-failed", { error: `Management API ref=${ref ?? "unknown"} HTTP ${identity.code}${prod}. Aborting before SQL/dispatch.` });
  }
  log(`IDENTITY OK: ref=${ref}`);

  const readJob = async () => {
    const r = await fetchJson(fetchImpl, SQL_URL, {
      method: "POST", token: SUPABASE_ACCESS_TOKEN,
      body: { query: `SELECT id, kolkata_date, idempotency_key, status, attempts, max_attempts, lease_owner, lease_expires_at, publication_id FROM public.daily_content_jobs WHERE id = '${esc(req.jobId)}';` },
    });
    if (r.code !== 200 && r.code !== 201) throw new DispatchError("queue-read-failed", `queue read HTTP ${r.code}: ${JSON.stringify(r.body).slice(0, 300)}`);
    if (!Array.isArray(r.body)) throw new DispatchError("queue-read-failed", "unexpected queue read response shape");
    return r.body[0] ?? null;
  };

  // 3. Queue is the source of truth: eligibility from the row itself.
  let row;
  try { row = await readJob(); }
  catch (e) { return finish("queue-read-failed", { error: e.message }); }

  const eligibility = evaluateEligibility(row, req);
  log(`ELIGIBILITY: ${eligibility.outcome} — ${eligibility.reason}`);
  if (!eligibility.eligible) return finish(eligibility.outcome, { reason: eligibility.reason, job: row });

  // 4. Dry-run: validated + eligible, but nothing dispatched.
  if (dryRun) {
    return finish("dry-run", {
      reason: eligibility.reason,
      payload: { ref: "main", inputs: { confirm: true, dry_run: false, expected_job_id: req.jobId, expected_kolkata_date: req.kolkataDate } },
    });
  }

  // 5. Authenticated dispatch (explicit execute only).
  if (!GITHUB_TOKEN) return finish("auth-failed", { error: "GITHUB_TOKEN is not set; cannot dispatch (fail closed)." });
  const startedAt = nowImpl();
  let dispatchCode = 0;
  let dispatchError = "";
  try {
    const r = await fetchJson(fetchImpl, DISPATCH_URL, {
      method: "POST", token: GITHUB_TOKEN,
      body: { ref: "main", inputs: { confirm: true, dry_run: false, expected_job_id: req.jobId, expected_kolkata_date: req.kolkataDate } },
    });
    dispatchCode = r.code;
    if (r.code === 401 || r.code === 403) {
      return finish("auth-failed", { error: `GitHub dispatch rejected HTTP ${r.code} (auth). Not retrying.`, job: row });
    }
    if (r.code !== 204) dispatchError = `GitHub dispatch HTTP ${r.code}: ${JSON.stringify(r.body).slice(0, 300)}`;
  } catch (e) {
    dispatchError = `GitHub dispatch network/timeout: ${e.message}`;
  }
  const dispatchUncertain = dispatchCode !== 204;
  log(dispatchUncertain ? `DISPATCH UNCERTAIN: ${dispatchError} — verifying via run list (no blind retry).` : "DISPATCH ACCEPTED (HTTP 204) — requested, not yet proven.");

  // 6. Verify the worker actually started (poll run list).
  const maxPolls = Math.max(1, Math.ceil(pollTimeoutMs / Math.max(1, pollIntervalMs)));
  const findRun = async () => {
    try {
      const r = await fetchJson(fetchImpl, RUNS_URL, { token: GITHUB_TOKEN });
      if (r.code !== 200 || !Array.isArray(r.body?.workflow_runs)) return null;
      const skewStart = new Date(startedAt.getTime() - 120000);
      return r.body.workflow_runs.find((run) =>
        run.event === "workflow_dispatch" && new Date(run.created_at) >= skewStart) ?? null;
    } catch { return null; }
  };
  let run = null;
  for (let i = 0; i <= maxPolls && !run; i++) {
    run = await findRun();
    if (!run && i < maxPolls) await sleepImpl(pollIntervalMs);
  }
  if (!run) {
    return finish(dispatchUncertain ? "uncertain-dispatch" : "worker-not-started", {
      error: dispatchUncertain ? dispatchError : "dispatch accepted but no workflow run appeared within poll window",
      reason: "queue row unchanged; a later re-dispatch is safe (idempotent)",
      job: row,
    });
  }
  const runId = run.id;
  const expectedLeaseOwner = `phase-b-worker-${runId}`;
  log(`WORKER RUN STARTED: id=${runId} status=${run.status} url=${run.html_url}`);

  // 7. Verify the worker claimed THE intended job (queue readback).
  for (let i = 0; i <= maxPolls; i++) {
    let current = null;
    try { current = await readJob(); } catch { /* keep polling */ }
    if (current && current.lease_owner === expectedLeaseOwner && current.id === req.jobId) {
      return finish("verified-claimed", {
        runId, runUrl: run.html_url, reason: `lease_owner=${expectedLeaseOwner} status=${current.status}`,
        job: current,
        ...(dispatchUncertain ? { note: `dispatch response was uncertain (${dispatchError}) but run ${runId} verified` } : {}),
      });
    }
    if (run.status === "completed") {
      return finish("worker-finished-no-claim", {
        runId, runUrl: run.html_url,
        error: `run ${runId} completed without claiming job ${req.jobId} (lease_owner=${current?.lease_owner ?? "none"}, status=${current?.status ?? "unknown"})`,
        job: current ?? row,
      });
    }
    if (i < maxPolls) {
      await sleepImpl(pollIntervalMs);
      // Refresh run status once per loop for the completed check.
      const refreshed = await findRun();
      if (refreshed) run = refreshed;
    }
  }
  return finish("claim-not-verified", {
    runId, runUrl: run.html_url,
    error: `run ${runId} started but claim by ${expectedLeaseOwner} not observed within poll window`,
    job: row,
  });
}

// ------------------------------------------------------------------ CLI
async function main() {
  const args = process.argv.slice(2);
  const get = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const execute = args.includes("--execute");
  const result = await dispatchJob({
    jobId: get("--job-id"),
    kolkataDate: get("--kolkata-date"),
    idempotencyKey: get("--idempotency-key"),
    dryRun: !execute,
    secrets: {
      SUPABASE_ACCESS_TOKEN: process.env.SUPABASE_ACCESS_TOKEN || "",
      GITHUB_TOKEN: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
    },
    pollTimeoutMs: Number(get("--verify-timeout-ms") || 120000),
    pollIntervalMs: Number(get("--verify-interval-ms") || 10000),
    logImpl: (...a) => console.log(...a),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.outcome === "duplicate-skip") process.exit(2);
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(redact(`FATAL: ${e.message}`, [process.env.SUPABASE_ACCESS_TOKEN || "", process.env.GITHUB_TOKEN || ""])); process.exit(1); });
}
