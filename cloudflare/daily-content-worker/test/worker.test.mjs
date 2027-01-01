import assert from "node:assert/strict";
import fs from "node:fs";
import { default as worker, runSchedule, validateConfig, __test } from "../src/index.mjs";

const env = {
  WORKER_ENV: "rehearsal",
  SUPABASE_URL: "https://rehearsal-project.supabase.co",
  GITHUB_OWNER: "abedinmolla2025",
  GITHUB_REPO: "noorapp",
  GITHUB_REF: "rehearsal/daily-content-worker",
  POSTER_WORKFLOW: "phase-e-poster-prepare-rehearsal.yml",
  ALLOWED_POSTER_WORKFLOWS: '["phase-e-poster-prepare-rehearsal.yml"]',
  DAILY_CONTENT_CRON_SECRET: "test-rehearsal-supabase-secret",
  GITHUB_ACTIONS_DISPATCH_TOKEN: "test-rehearsal-github-token",
};

function response(status, body, options = {}) {
  const payload = status === 204 ? null : (body === undefined ? "" : options.raw ? body : JSON.stringify(body));
  return new Response(payload, { status, headers: { "content-type": options.contentType || "application/json" } });
}

function mockFetch(sequence) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const next = sequence.shift();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(url, init) : next;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function requestBody(call) { return JSON.parse(call.init.body); }

async function testDailyPlanDispatch() {
  __test.reset();
  const f = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-01" }), response(200, { workflow_runs: [] }), response(204)]);
  const result = await runSchedule("daily", env, f);
  assert.equal(result.poster.dispatched, true);
  assert.deepEqual(requestBody(f.calls[0]), { plan_only: true });
  assert.match(f.calls[2].url, /abedinmolla2025\/noorapp\/actions\/workflows\/phase-e-poster-prepare-rehearsal\.yml\/dispatches$/);
}

async function testRetryHealDispatch() {
  __test.reset();
  const f = mockFetch([response(200, { healed: "planned", hold: "poster_pending", kolkata_date: "2027-01-01" }), response(200, { workflow_runs: [] }), response(204)]);
  const result = await runSchedule("retry", env, f);
  assert.equal(result.poster.dispatched, true);
  assert.deepEqual(requestBody(f.calls[0]), { retry_only: true, heal: true });
}

async function testMissingBindingFailsClosed() {
  await assert.rejects(() => runSchedule("daily", { ...env, DAILY_CONTENT_CRON_SECRET: "" }, mockFetch([])), /missing_binding:DAILY_CONTENT_CRON_SECRET/);
  await assert.rejects(() => runSchedule("daily", { ...env, POSTER_WORKFLOW: "" }, mockFetch([])), /missing_binding:POSTER_WORKFLOW/);
  assert.throws(() => validateConfig({ ...env, SUPABASE_URL: "http://rehearsal-project.supabase.co" }), /supabase_url_must_be_https/);
  assert.throws(() => validateConfig({ ...env, ALLOWED_POSTER_WORKFLOWS: "not-json" }), /invalid_workflow_allowlist/);
}

async function testProductionTargetsRejectedInRehearsal() {
  assert.throws(() => validateConfig({ ...env, SUPABASE_URL: "https://llicfiepatzgllmjhzbw.supabase.co" }), /production_supabase_forbidden_in_rehearsal/);
  assert.throws(() => validateConfig({ ...env, GITHUB_REF: "main" }), /same_repository_rehearsal_target_requires_dedicated_branch/);
  assert.throws(() => validateConfig({ ...env, GITHUB_OWNER: "other-owner" }), /same_repository_rehearsal_target_requires_dedicated_branch/);
  assert.throws(() => validateConfig({ ...env, POSTER_WORKFLOW: "phase-e-daily-content-poster-production.yml", ALLOWED_POSTER_WORKFLOWS: '["phase-e-daily-content-poster-production.yml"]' }), /production_workflow_forbidden_in_rehearsal/);
}

async function testStaticRehearsalConfigRejectsProductionTargets() {
  const source = fs.readFileSync(new URL("../src/index.mjs", import.meta.url), "utf8");
  const config = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const rehearsalBlock = config.slice(config.indexOf("[env.rehearsal]"));
  assert.equal(source.includes("llicfiepatzgllmjhzbw.supabase.co"), false);
  assert.equal(source.includes("phase-e-publish-production.yml/dispatches"), false);
  assert.equal(source.includes("phase-e-poster-generate-production.yml"), false);
  assert.equal(rehearsalBlock.includes("llicfiepatzgllmjhzbw.supabase.co"), false);
  assert.match(rehearsalBlock, /GITHUB_OWNER = "abedinmolla2025"/);
  assert.match(rehearsalBlock, /GITHUB_REPO = "noorapp"/);
  assert.match(rehearsalBlock, /GITHUB_REF = "rehearsal\/daily-content-worker"/);
  assert.equal(rehearsalBlock.includes("phase-e-poster-generate-production.yml"), false);
}

async function testRehearsalPreparationWorkflowIsNonPublishing() {
  const workflow = fs.readFileSync(new URL("../../../.github/workflows/phase-e-poster-prepare-rehearsal.yml", import.meta.url), "utf8");
  assert.match(workflow, /refs\/heads\/rehearsal\/daily-content-worker/);
  assert.match(workflow, /https:\/\/cazdbxxffvdnsdatjsrx\.supabase\.co/);
  assert.match(workflow, /set_poster/);
  assert.doesNotMatch(workflow, /publish_planned/);
  assert.doesNotMatch(workflow, /phase-e-publish-production\.yml/);
  assert.doesNotMatch(workflow, /facebook/i);
  assert.doesNotMatch(workflow, /llicfiepatzgllmjhzbw\.supabase\.co/);
  assert.doesNotMatch(workflow, /actions:\s*write/);
  assert.match(workflow, /permissions:\s*\n\s+contents:\s+read/);
}

async function testInvalidExternalRequestsFailClosed() {
  assert.equal((await worker.fetch(new Request("https://worker.example/dispatch", { method: "POST" }))).status, 404);
  assert.equal((await worker.fetch(new Request("https://worker.example/", { method: "GET" }))).status, 404);
}

async function testDuplicateDispatchPrevention() {
  __test.reset();
  const first = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-01" }), response(200, { workflow_runs: [] }), response(204)]);
  await runSchedule("daily", env, first);
  const second = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-01" })]);
  const result = await runSchedule("daily", env, second);
  assert.equal(result.poster.deduped, true);
  assert.equal(second.calls.length, 1);
}

async function testActivePosterRunIsSafeAndRechecked() {
  __test.reset();
  const active = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-04" }), response(200, { workflow_runs: [{ status: "in_progress" }] })]);
  const held = await runSchedule("daily", env, active);
  assert.equal(held.poster.active, true);
  const clear = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-04" }), response(200, { workflow_runs: [] }), response(204)]);
  const dispatched = await runSchedule("daily", env, clear);
  assert.equal(dispatched.poster.dispatched, true);
}

async function testSupabaseErrorsAndMalformedResponses() {
  __test.reset();
  const errorPayload = mockFetch([response(200, { error: { code: "invalid_request" } })]);
  const rejected = await runSchedule("daily", env, errorPayload);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.stage, "supabase");
  assert.equal(rejected.status, 200);
  assert.equal(errorPayload.calls.length, 1);

  const malformed = mockFetch([response(200, "not-json", { raw: true }), response(200, "not-json", { raw: true }), response(200, "not-json", { raw: true })]);
  await assert.rejects(() => runSchedule("daily", env, malformed), /invalid_json_body/);
  assert.equal(malformed.calls.length, 2);
}

async function testGithubErrorsAndMalformedRuns() {
  __test.reset();
  const precheckDenied = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-05" }), response(403, { message: "forbidden" })]);
  await assert.rejects(() => runSchedule("daily", env, precheckDenied), /github_active_run_check_403/);

  __test.reset();
  const denied = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-05" }), response(200, { workflow_runs: [] }), response(403, { message: "forbidden" })]);
  const result = await runSchedule("daily", env, denied);
  assert.equal(result.poster.rejected, true);
  assert.equal(result.poster.status, 403);

  __test.reset();
  const malformed = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-06" }), response(200, { unexpected: true })]);
  await assert.rejects(() => runSchedule("daily", env, malformed), /invalid_github_runs_response/);
}

async function testTimeoutHasUncertainOutcomeAndIsNotBlindlyRetried() {
  __test.reset();
  const timeout = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-07" }), response(200, { workflow_runs: [] }), new Error("timeout")]);
  const first = await runSchedule("daily", env, timeout);
  assert.equal(first.poster.uncertain, true);
  assert.equal(first.poster.dispatched, false);

  const second = mockFetch([response(200, { planned: true, kolkata_date: "2027-01-07" })]);
  const retry = await runSchedule("daily", env, second);
  assert.equal(retry.poster.uncertain, true);
  assert.equal(retry.poster.deduped, true);
  assert.equal(second.calls.length, 1);
}

async function testNoSecretLoggingAndNoPublicationDispatch() {
  __test.reset();
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try { await runSchedule("daily", env, mockFetch([response(200, { reason: "paused" })])); } finally { console.log = original; }
  const output = logs.join("\n");
  assert.equal(output.includes(env.DAILY_CONTENT_CRON_SECRET), false);
  assert.equal(output.includes(env.GITHUB_ACTIONS_DISPATCH_TOKEN), false);
  assert.equal(fs.readFileSync(new URL("../src/index.mjs", import.meta.url), "utf8").includes("phase-e-publish-production.yml/dispatches"), false);
  assert.equal(__test.isErrorPayload({ error: "x" }), true);
  assert.equal(__test.isErrorPayload({ ok: false }), true);
  assert.equal(__test.isErrorPayload({ planned: true }), false);
}

const tests = [
  testDailyPlanDispatch,
  testRetryHealDispatch,
  testMissingBindingFailsClosed,
  testProductionTargetsRejectedInRehearsal,
  testStaticRehearsalConfigRejectsProductionTargets,
  testRehearsalPreparationWorkflowIsNonPublishing,
  testInvalidExternalRequestsFailClosed,
  testDuplicateDispatchPrevention,
  testActivePosterRunIsSafeAndRechecked,
  testSupabaseErrorsAndMalformedResponses,
  testGithubErrorsAndMalformedRuns,
  testTimeoutHasUncertainOutcomeAndIsNotBlindlyRetried,
  testNoSecretLoggingAndNoPublicationDispatch,
];

for (const test of tests) { await test(); console.log(`PASS ${test.name}`); }
console.log(`PASS ${tests.length} remediation tests`);
