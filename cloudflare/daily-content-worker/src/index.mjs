const GITHUB_API = "https://api.github.com";
const POSTER_INPUTS = { confirm: "true", formats: "portrait,square", layout: "c", compare: "false" };
const MAX_ATTEMPTS = 2;
const REQUEST_TIMEOUT_MS = 15_000;
const dispatchKeys = new Map();

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

function safeLog(message, fields = {}) {
  console.log(JSON.stringify({ component: "daily-content-worker", message, ...fields }));
}

function timeoutSignal(ms) {
  if (typeof AbortSignal?.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = REQUEST_TIMEOUT_MS) {
  return fetchImpl(url, { ...init, signal: timeoutSignal(timeoutMs) });
}

async function readJson(response) {
  const text = await response.text();
  if (!text) throw new Error("empty_json_body");
  try { return JSON.parse(text); } catch { throw new Error("invalid_json_body"); }
}

function isRetryableStatus(status) { return status === 408 || status === 429 || status >= 500; }

function isErrorPayload(payload) {
  return Boolean(payload && typeof payload === "object" && (payload.error !== undefined || payload.ok === false));
}

function parseAllowlist(raw) {
  if (typeof raw !== "string" || raw.length === 0) throw new Error("missing_workflow_allowlist");
  let list;
  try { list = JSON.parse(raw); } catch { throw new Error("invalid_workflow_allowlist"); }
  if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== "string")) throw new Error("invalid_workflow_allowlist");
  return new Set(list);
}

export function validateConfig(env) {
  const required = ["WORKER_ENV", "SUPABASE_URL", "GITHUB_OWNER", "GITHUB_REPO", "GITHUB_REF", "POSTER_WORKFLOW", "ALLOWED_POSTER_WORKFLOWS", "DAILY_CONTENT_CRON_SECRET", "GITHUB_ACTIONS_DISPATCH_TOKEN"];
  for (const key of required) if (typeof env?.[key] !== "string" || env[key].length === 0) throw new Error(`missing_binding:${key}`);
  if (!new Set(["rehearsal", "production"]).has(env.WORKER_ENV)) throw new Error("invalid_worker_environment");
  let supabase;
  try { supabase = new URL(env.SUPABASE_URL); } catch { throw new Error("invalid_supabase_url"); }
  if (supabase.protocol !== "https:") throw new Error("supabase_url_must_be_https");
  if (env.WORKER_ENV === "rehearsal" && /llicfiepatzgllmjhzbw\.supabase\.co$/i.test(supabase.hostname)) throw new Error("production_supabase_forbidden_in_rehearsal");
  if (env.WORKER_ENV === "rehearsal" && env.GITHUB_REPO.toLowerCase() === "noorapp" && (env.GITHUB_OWNER !== "abedinmolla2025" || env.GITHUB_REF !== "rehearsal/daily-content-worker")) throw new Error("same_repository_rehearsal_target_requires_dedicated_branch");
  if (!/^[A-Za-z0-9_.-]+$/.test(env.GITHUB_OWNER) || !/^[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO)) throw new Error("invalid_github_target");
  if (!/^[A-Za-z0-9_.\/-]+$/.test(env.GITHUB_REF) || env.GITHUB_REF.includes("..") || env.GITHUB_REF.startsWith("/") || env.GITHUB_REF.endsWith("/")) throw new Error("invalid_github_ref");
  const allowlist = parseAllowlist(env.ALLOWED_POSTER_WORKFLOWS);
  if (!allowlist.has(env.POSTER_WORKFLOW)) throw new Error("poster_workflow_not_allowlisted");
  if (!/^phase-e-(?:daily-content-poster|poster-prepare)-[a-z0-9-]+\.yml$/.test(env.POSTER_WORKFLOW)) throw new Error("invalid_poster_workflow");
  if (env.WORKER_ENV === "rehearsal" && /production/i.test(env.POSTER_WORKFLOW)) throw new Error("production_workflow_forbidden_in_rehearsal");
  return { supabaseFunction: `${supabase.toString().replace(/\/$/, "")}/functions/v1/daily-content`, allowlist };
}

async function callSupabase(env, mode, fetchImpl) {
  const config = validateConfig(env);
  const body = mode === "daily" ? { plan_only: true } : { retry_only: true, heal: true };
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchWithTimeout(fetchImpl, config.supabaseFunction, { method: "POST", headers: { authorization: `Bearer ${env.DAILY_CONTENT_CRON_SECRET}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      const payload = await readJson(response);
      if (response.ok && !isErrorPayload(payload)) return { payload, status: response.status };
      if (response.ok && isErrorPayload(payload)) return { payload: null, status: response.status, rejected: true, errorPayload: true };
      if (!isRetryableStatus(response.status) || attempt === MAX_ATTEMPTS) return { payload: null, status: response.status, rejected: true };
      lastError = new Error(`supabase_http_${response.status}`);
    } catch (error) { lastError = error; if (attempt === MAX_ATTEMPTS) break; }
  }
  safeLog("supabase_unavailable", { mode, environment: env.WORKER_ENV, attempts: MAX_ATTEMPTS });
  throw new Error(lastError?.message || "supabase_unavailable");
}

function requiresPoster(mode, payload) {
  if (!payload || payload.reason === "paused" || payload.dry_run === true) return false;
  return mode === "daily" ? payload.planned === true || payload.deduped === true : payload.healed === "planned" || ["poster_pending", "poster_failed"].includes(payload.hold);
}

function dispatchKey(mode, payload, workflow) {
  const date = typeof payload?.kolkata_date === "string" ? payload.kolkata_date : "unknown-date";
  return `${mode}:${date}:${workflow}`;
}

async function hasActivePosterRun(env, config, fetchImpl) {
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${env.POSTER_WORKFLOW}/runs?per_page=20`;
  const response = await fetchWithTimeout(fetchImpl, url, { method: "GET", headers: { accept: "application/vnd.github+json", authorization: `Bearer ${env.GITHUB_ACTIONS_DISPATCH_TOKEN}`, "x-github-api-version": "2022-11-28" } });
  if (!response.ok) throw new Error(`github_active_run_check_${response.status}`);
  const payload = await readJson(response);
  if (!Array.isArray(payload?.workflow_runs)) throw new Error("invalid_github_runs_response");
  return payload.workflow_runs.some((run) => run?.status === "queued" || run?.status === "in_progress");
}

async function dispatchPoster(env, payload, mode, fetchImpl) {
  const config = validateConfig(env);
  const workflow = env.POSTER_WORKFLOW;
  const key = dispatchKey(mode, payload, workflow);
  const previous = dispatchKeys.get(key);
  if (["dispatched", "in_flight"].includes(previous)) return { dispatched: false, deduped: true };
  if (previous === "uncertain") return { dispatched: false, uncertain: true, deduped: true };
  dispatchKeys.set(key, "in_flight");
  if (await hasActivePosterRun(env, config, fetchImpl)) { dispatchKeys.delete(key); return { dispatched: false, active: true }; }
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${workflow}/dispatches`;
  try {
    const response = await fetchWithTimeout(fetchImpl, url, { method: "POST", headers: { accept: "application/vnd.github+json", authorization: `Bearer ${env.GITHUB_ACTIONS_DISPATCH_TOKEN}`, "content-type": "application/json", "x-github-api-version": "2022-11-28" }, body: JSON.stringify({ ref: env.GITHUB_REF, inputs: POSTER_INPUTS }) });
    if (response.status !== 204) { dispatchKeys.delete(key); return { dispatched: false, rejected: true, status: response.status }; }
    dispatchKeys.set(key, "dispatched");
    return { dispatched: true, key };
  } catch (error) {
    dispatchKeys.set(key, "uncertain");
    safeLog("github_dispatch_outcome_unknown", { mode, environment: env.WORKER_ENV, workflow });
    return { dispatched: false, uncertain: true, error: "dispatch_outcome_unknown" };
  }
}

export async function runSchedule(mode, env, fetchImpl = fetch) {
  if (mode !== "daily" && mode !== "retry") throw new Error("invalid_schedule_mode");
  const result = await callSupabase(env, mode, fetchImpl);
  if (result.rejected) return { ok: false, stage: "supabase", status: result.status };
  if (!requiresPoster(mode, result.payload)) return { ok: true, mode, poster: false, supabase: result.payload };
  return { ok: true, mode, poster: await dispatchPoster(env, result.payload, mode, fetchImpl), supabase: result.payload };
}

export default {
  async fetch() { return json(404, { ok: false, error: "Not found" }); },
  async scheduled(controller, env, ctx) {
    const mode = controller?.cron === "0 14 * * *" ? "daily" : controller?.cron === "*/15 * * * *" ? "retry" : null;
    if (!mode) return;
    ctx?.waitUntil?.(runSchedule(mode, env));
  },
};

export const __test = { dispatchKeys, reset() { dispatchKeys.clear(); }, requiresPoster, isErrorPayload };
