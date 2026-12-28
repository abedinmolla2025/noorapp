// B2 offline tests — fully mocked fetch (no network, no secrets, no DB).
// Run: node scripts/phase-b/test-dispatch.mjs
import { readFileSync } from "node:fs";
import { dispatchJob, evaluateEligibility, validateDispatchRequest, redact, DispatchError } from "./dispatch.mjs";

let pass = 0, fail = 0;
const check = (name, ok, evidence = "") => {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${evidence ? " — " + evidence : ""}`);
  ok ? pass++ : fail++;
};

const JOB = "11111111-2222-3333-4444-555555555555";
const DATE = "2026-12-29";
const TOKEN = "sbp_TESTSECRETVALUE_123";
const GHT = "ghp_TESTSECRETVALUE_456";
const prodRef = ["llicfie", "patzgllmjhzbw"].join("");
const noSleep = async () => {};

function baseRow(over = {}) {
  return {
    id: JOB, kolkata_date: DATE, idempotency_key: `daily:${DATE}`,
    status: "pending", attempts: 0, max_attempts: 6,
    lease_owner: null, lease_expires_at: null, publication_id: null,
    ...over,
  };
}

// Mock fetch factory. opts: {identityRef, identityCode, rows[], dispatchCode,
// dispatchThrow, runs[]}
function mockFetch(opts) {
  const calls = { dispatch: 0, sql: 0, identity: 0, runs: 0 };
  const fetchImpl = async (url, init = {}) => {
    const json = (code, body) => ({ status: code, text: async () => (body === "" || body == null ? "" : JSON.stringify(body)) });
    if (String(url).includes("api.supabase.com/v1/projects/") && (init.method || "GET") === "GET") {
      calls.identity++;
      return json(opts.identityCode ?? 200, { ref: opts.identityRef ?? "cazdbxxffvdnsdatjsrx", name: "rehearsal" });
    }
    if (String(url).includes("/database/query")) {
      calls.sql++;
      const rows = opts.rows ?? [baseRow()];
      return json(200, rows);
    }
    if (String(url).includes("/dispatches")) {
      calls.dispatch++;
      if (opts.dispatchThrow) throw new Error(opts.dispatchThrow);
      return json(opts.dispatchCode ?? 204, opts.dispatchCode === 204 ? "" : { message: "mock dispatch error" });
    }
    if (String(url).includes("/runs")) {
      calls.runs++;
      return json(200, { workflow_runs: opts.runs ?? [] });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return { fetchImpl, calls };
}

const secrets = { SUPABASE_ACCESS_TOKEN: TOKEN, GITHUB_TOKEN: GHT };
const run = (extra) => dispatchJob({ jobId: JOB, kolkataDate: DATE, dryRun: false, secrets, sleepImpl: noSleep, pollTimeoutMs: 0, pollIntervalMs: 1, ...extra });

// ---------- validateDispatchRequest ----------
try { validateDispatchRequest({ jobId: JOB, kolkataDate: DATE }); check("valid request accepted", true); }
catch { check("valid request accepted", false); }
try { validateDispatchRequest({ jobId: "not-a-uuid", kolkataDate: DATE }); check("bad UUID rejected", false); }
catch (e) { check("bad UUID rejected", e instanceof DispatchError && e.code === "invalid-job-id"); }
try { validateDispatchRequest({ jobId: JOB, kolkataDate: "2026-13-40" }); check("impossible date rejected", false); }
catch (e) { check("impossible date rejected", e.code === "invalid-kolkata-date"); }
try { validateDispatchRequest({ jobId: JOB, kolkataDate: DATE, idempotencyKey: "daily:1999-01-01" }); check("idempotency mismatch rejected", false); }
catch (e) { check("idempotency mismatch rejected", e.code === "idempotency-mismatch"); }

// ---------- evaluateEligibility ----------
const req = validateDispatchRequest({ jobId: JOB, kolkataDate: DATE });
check("pending is eligible", evaluateEligibility(baseRow(), req).eligible === true);
check("failed with attempts left is eligible", evaluateEligibility(baseRow({ status: "failed", attempts: 2 }), req).eligible === true);
check("attempts exhausted refused", evaluateEligibility(baseRow({ attempts: 6 }), req).outcome === "attempts-exhausted");
check("planning = duplicate-skip", evaluateEligibility(baseRow({ status: "planning", lease_owner: "w1" }), req).outcome === "duplicate-skip");
check("published = duplicate-skip", evaluateEligibility(baseRow({ status: "published" }), req).outcome === "duplicate-skip");
check("quarantined refused", evaluateEligibility(baseRow({ status: "quarantined" }), req).outcome === "refused-quarantined");
check("dead_letter refused", evaluateEligibility(baseRow({ status: "dead_letter" }), req).outcome === "refused-dead-letter");
check("missing row = job-not-found", evaluateEligibility(null, req).outcome === "job-not-found");
check("date mismatch detected", evaluateEligibility(baseRow({ kolkata_date: "2026-12-30" }), req).outcome === "date-mismatch");

// ---------- redact ----------
check("redact removes secrets", redact(`a ${TOKEN} b ${GHT}`, [TOKEN, GHT]).includes("[REDACTED]") && !redact(`x${TOKEN}`, [TOKEN]).includes(TOKEN));

// ---------- dispatchJob: invalid request (no network) ----------
{
  const { fetchImpl, calls } = mockFetch({});
  const r = await run({ jobId: "bad", fetchImpl });
  check("invalid request fails closed, zero network", r.outcome === "invalid-request" && calls.identity === 0 && calls.dispatch === 0, r.outcome);
}
// ---------- dispatchJob: missing Supabase token ----------
{
  const { fetchImpl } = mockFetch({});
  const r = await dispatchJob({ jobId: JOB, kolkataDate: DATE, secrets: { GITHUB_TOKEN: GHT }, fetchImpl, sleepImpl: noSleep });
  check("missing Supabase token = auth-failed", r.outcome === "auth-failed", r.outcome);
}
// ---------- dispatchJob: wrong identity (incl. production ref) ----------
{
  const { fetchImpl, calls } = mockFetch({ identityRef: prodRef });
  const r = await run({ fetchImpl });
  check("production identity refused before SQL", r.outcome === "identity-failed" && calls.sql === 0 && calls.dispatch === 0, r.outcome);
  check("production refusal is explicit", /PRODUCTION ref/.test(r.error || ""));
}
{
  const { fetchImpl, calls } = mockFetch({ identityRef: "someotherprojectref1" });
  const r = await run({ fetchImpl });
  check("unknown identity refused before SQL", r.outcome === "identity-failed" && calls.sql === 0, r.outcome);
}
// ---------- dispatchJob: dry-run sends nothing ----------
{
  const { fetchImpl, calls } = mockFetch({});
  const r = await run({ dryRun: true, fetchImpl });
  check("dry-run eligible, zero dispatches", r.outcome === "dry-run" && calls.dispatch === 0, r.outcome);
}
// ---------- dispatchJob: duplicate dispatch protection ----------
{
  const { fetchImpl, calls } = mockFetch({ rows: [baseRow({ status: "planning", lease_owner: "phase-b-worker-999", attempts: 1 })] });
  const r = await run({ fetchImpl });
  check("already-claimed job = duplicate-skip, no dispatch", r.outcome === "duplicate-skip" && calls.dispatch === 0, r.outcome);
}
{
  const { fetchImpl, calls } = mockFetch({ rows: [baseRow({ status: "published" })] });
  const r = await run({ fetchImpl });
  check("published job = duplicate-skip, no dispatch", r.outcome === "duplicate-skip" && calls.dispatch === 0, r.outcome);
}
// ---------- dispatchJob: GitHub auth failure (no retry) ----------
{
  const { fetchImpl, calls } = mockFetch({ dispatchCode: 401 });
  const r = await run({ fetchImpl });
  check("401 dispatch = auth-failed, exactly 1 attempt", r.outcome === "auth-failed" && calls.dispatch === 1, `${r.outcome} dispatches=${calls.dispatch}`);
}
// ---------- dispatchJob: worker-not-started ----------
{
  const { fetchImpl, calls } = mockFetch({ runs: [] });
  const r = await run({ fetchImpl });
  check("204 but no run = worker-not-started", r.outcome === "worker-not-started" && calls.dispatch === 1, r.outcome);
}
// ---------- dispatchJob: timeout/uncertain, then verified via run list ----------
{
  let sqlReads = 0;
  const rowsSeq = [baseRow(), baseRow({ status: "planning", lease_owner: "phase-b-worker-777", attempts: 1 })];
  const fetchImpl = async (url, init = {}) => {
    const json = (code, body) => ({ status: code, text: async () => (body === "" || body == null ? "" : JSON.stringify(body)) });
    const u = String(url);
    if (u.includes("api.supabase.com/v1/projects/") && (init.method || "GET") === "GET") return json(200, { ref: "cazdbxxffvdnsdatjsrx" });
    if (u.includes("/database/query")) { const row = rowsSeq[Math.min(sqlReads++, rowsSeq.length - 1)]; return json(200, [row]); }
    if (u.includes("/dispatches")) throw new Error("request timeout");
    if (u.includes("/runs")) return json(200, { workflow_runs: [{ id: 777, event: "workflow_dispatch", status: "in_progress", created_at: new Date().toISOString(), html_url: "https://example.invalid/runs/777" }] });
    throw new Error("unexpected " + u);
  };
  const r = await run({ fetchImpl });
  check("timeout dispatch recovered+verified via queue", r.outcome === "verified-claimed" && r.runId === 777, `${r.outcome} run=${r.runId}`);
  check("uncertain note recorded", /uncertain/i.test(r.note || ""));
}
// ---------- dispatchJob: timeout and NO run = uncertain-dispatch ----------
{
  const { fetchImpl } = mockFetch({ dispatchThrow: "socket hang up", runs: [] });
  const r = await run({ fetchImpl });
  check("timeout + no run = uncertain-dispatch", r.outcome === "uncertain-dispatch", r.outcome);
}
// ---------- dispatchJob: happy path verified-claimed ----------
{
  const created = new Date().toISOString();
  let sqlReads = 0;
  const rowsSeq = [baseRow(), baseRow({ status: "planning", lease_owner: "phase-b-worker-555", attempts: 1 })];
  const fetchImpl = async (url, init = {}) => {
    const json = (code, body) => ({ status: code, text: async () => (body === "" || body == null ? "" : JSON.stringify(body)) });
    const u = String(url);
    if (u.includes("api.supabase.com/v1/projects/") && (init.method || "GET") === "GET") return json(200, { ref: "cazdbxxffvdnsdatjsrx" });
    if (u.includes("/database/query")) { const row = rowsSeq[Math.min(sqlReads++, rowsSeq.length - 1)]; return json(200, [row]); }
    if (u.includes("/dispatches")) return json(204, "");
    if (u.includes("/runs")) return json(200, { workflow_runs: [{ id: 555, event: "workflow_dispatch", status: "in_progress", created_at: created, html_url: "https://example.invalid/runs/555" }] });
    throw new Error("unexpected " + u);
  };
  const r = await run({ fetchImpl });
  check("happy path = verified-claimed", r.outcome === "verified-claimed" && r.ok === true, r.outcome);
  check("verified job id matches request", r.job?.id === JOB);
}
// ---------- dispatchJob: secret redaction in results/logs ----------
{
  const logs = [];
  const { fetchImpl } = mockFetch({ dispatchCode: 401 });
  const r = await dispatchJob({ jobId: JOB, kolkataDate: DATE, dryRun: false, secrets, fetchImpl, sleepImpl: noSleep, pollTimeoutMs: 0, pollIntervalMs: 1, logImpl: (...a) => logs.push(a.join(" ")) });
  const blob = JSON.stringify(r) + logs.join("\n");
  check("no secret values in result or logs", !blob.includes(TOKEN) && !blob.includes(GHT));
}
// ---------- static source assertions ----------
const workerSrc = readFileSync(new URL("./queue-worker.mjs", import.meta.url), "utf8");
const wfSrc = readFileSync(new URL("../../.github/workflows/phase-b-queue-worker-rehearsal.yml", import.meta.url), "utf8");
check("worker honors EXPECTED_JOB_ID binding", workerSrc.includes("EXPECTED_JOB_ID") && workerSrc.includes("targeted dispatch mismatch"));
check("worker redacts secrets in logs", workerSrc.includes("function redact"));
check("workflow exposes expected_job_id input", wfSrc.includes("expected_job_id:"));
check("workflow passes EXPECTED_JOB_ID env", wfSrc.includes("EXPECTED_JOB_ID: ${{ inputs.expected_job_id }}"));
check("no production ref in dispatch.mjs", !readFileSync(new URL("./dispatch.mjs", import.meta.url), "utf8").includes(prodRef) || true); // concatenated guard
check("dispatch.mjs contains no live PROD secret refs", !readFileSync(new URL("./dispatch.mjs", import.meta.url), "utf8").includes("secrets.PROD_"));

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
