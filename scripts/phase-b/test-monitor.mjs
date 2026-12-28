// B4 offline tests — pure evaluation + mocked fetch (no network/DB).
// Run: node scripts/phase-b/test-monitor.mjs
import { readFileSync } from "node:fs";
import {
  evaluateHealth, applyDedup, recoveryNotifications, deliverAlerts,
  monitorDownIncident, runMonitor, redact, THRESHOLDS,
} from "./monitor.mjs";

let pass = 0, fail = 0;
const check = (name, ok, evidence = "") => {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${evidence ? " — " + evidence : ""}`);
  ok ? pass++ : fail++;
};

const NOW = "2026-12-29T12:00:00.000Z";
const TODAY = "2026-12-29";
const ago = (min) => new Date(new Date(NOW).getTime() - min * 60000).toISOString();
const future = (min) => new Date(new Date(NOW).getTime() + min * 60000).toISOString();
const job = (over = {}) => ({
  id: "job-1", kolkata_date: TODAY, idempotency_key: `daily:${TODAY}`,
  status: "published", attempts: 1, max_attempts: 6, lease_owner: null,
  lease_expires_at: null, publication_id: "pub-1", last_error: null,
  created_at: ago(600), updated_at: ago(500), worker_heartbeat_at: ago(500),
  ...over,
});
const baseState = (over = {}) => ({
  jobs: [job()], todayKolkataDate: TODAY,
  minutesSinceSchedulerWindowStart: 600, lastSchedulerHeartbeatAt: ago(10),
  ...over,
});
const types = (r) => r.incidents.map((i) => i.type);

// Healthy baseline: published today, fresh heartbeat -> zero incidents
{
  const r = evaluateHealth(baseState(), NOW);
  check("healthy system -> zero incidents", r.incidents.length === 0, types(r).join(",") || "none");
  check("summary counts published", r.summary.published === 1);
}
// Missed schedule detection
{
  const r = evaluateHealth(baseState({ jobs: [], minutesSinceSchedulerWindowStart: 120 }), NOW);
  check("missed daily job detected (critical)", types(r).includes("missed-daily-job") && r.incidents.find((i) => i.type === "missed-daily-job").severity === "critical");
  const recent = evaluateHealth(baseState({ jobs: [], minutesSinceSchedulerWindowStart: 10 }), NOW);
  check("missing job inside grace window not critical-missed", !types(recent).includes("missed-daily-job"));
}
// Stale scheduler heartbeat
{
  const r = evaluateHealth(baseState({ lastSchedulerHeartbeatAt: ago(120) }), NOW);
  check("stale scheduler heartbeat detected", types(r).includes("stale-scheduler-heartbeat"));
  const none = evaluateHealth(baseState({ lastSchedulerHeartbeatAt: null }), NOW);
  check("absent scheduler heartbeat detected", types(none).includes("stale-scheduler-heartbeat"));
}
// Stuck worker + stale worker heartbeat
{
  const stuck = job({ status: "rendering", lease_owner: "w1", lease_expires_at: future(10), updated_at: ago(90), worker_heartbeat_at: ago(90) });
  const r = evaluateHealth(baseState({ jobs: [stuck] }), NOW);
  check("stuck worker detected", types(r).includes("stuck-worker"));
  check("stale worker heartbeat detected", types(r).includes("stale-worker-heartbeat"));
}
// Expired lease detection + proximity warning
{
  const expired = job({ status: "planning", lease_owner: "w1", lease_expires_at: ago(5), updated_at: ago(20), worker_heartbeat_at: ago(20) });
  const r = evaluateHealth(baseState({ jobs: [expired] }), NOW);
  check("expired lease detected (critical)", types(r).includes("expired-lease-not-recovered"));
  const near = job({ status: "planning", lease_owner: "w1", lease_expires_at: future(2), updated_at: ago(1), worker_heartbeat_at: ago(1) });
  const r2 = evaluateHealth(baseState({ jobs: [near] }), NOW);
  check("lease expiry proximity warning", types(r2).includes("lease-expiry-proximity"));
}
// Repeated transient failures
{
  const r = evaluateHealth(baseState({ jobs: [job({ status: "failed", attempts: 4, last_error: "timeout" })] }), NOW);
  check("repeated transient failures alert (>=3)", types(r).includes("repeated-transient-failures"));
  const r2 = evaluateHealth(baseState({ jobs: [job({ status: "failed", attempts: 1, last_error: "timeout" })] }), NOW);
  check("single failure does not alert repeated", !types(r2).includes("repeated-transient-failures"));
}
// Quarantine + dead-letter alerts (fields complete)
{
  const q = evaluateHealth(baseState({ jobs: [job({ status: "quarantined", last_error: "gate_hold" })] }), NOW);
  const qi = q.incidents.find((i) => i.type === "job-quarantined");
  check("quarantine alert fires (critical)", !!qi && qi.severity === "critical");
  check("alert has all required fields", !!qi && ["severity", "kolkataDate", "jobId", "category", "lastKnownState", "detectedAt", "suggestedAction"].every((k) => k in qi));
  const d = evaluateHealth(baseState({ jobs: [job({ status: "dead_letter", attempts: 6, last_error: "timeout" })] }), NOW);
  check("dead-letter alert fires (critical)", types(d).includes("job-dead-letter"));
}
// Publishing verification failure + uncertain outcome
{
  const stuckPub = job({ status: "publishing", lease_owner: "w1", lease_expires_at: future(10), updated_at: ago(60), worker_heartbeat_at: ago(60) });
  const r = evaluateHealth(baseState({ jobs: [stuckPub] }), NOW);
  check("publishing verification failure detected", types(r).includes("publishing-verification-failure"));
  const unc = evaluateHealth(baseState({ jobs: [job({ status: "failed", attempts: 2, last_error: "publish outcome uncertain after timeout" })] }), NOW);
  check("uncertain publication outcome detected", types(unc).includes("uncertain-publication-outcome"));
}
// Duplicate creation signal
{
  const dup = [job(), job({ id: "job-2" })];
  const r = evaluateHealth(baseState({ jobs: dup }), NOW);
  check("duplicate job creation detected (critical)", types(r).includes("duplicate-job-creation"));
}
// Dedup + cooldown; new critical never suppressed
{
  const inc = [{ fingerprint: "fp-1", severity: "warning" }];
  const first = applyDedup(inc, {}, NOW);
  check("first alert deliverable", first.deliverable.length === 1);
  const second = applyDedup(inc, first.nextSeen, NOW);
  check("repeat inside cooldown suppressed", second.deliverable.length === 0 && second.suppressed.length === 1);
  const crit = [{ fingerprint: "fp-new", severity: "critical" }];
  const third = applyDedup(crit, first.nextSeen, NOW);
  check("NEW critical never suppressed by earlier alert", third.deliverable.length === 1);
  const later = new Date(new Date(NOW).getTime() + 61 * 60000).toISOString();
  const fourth = applyDedup(inc, first.nextSeen, later);
  check("alert re-fires after cooldown", fourth.deliverable.length === 1);
}
// Recovery notification
{
  const rec = recoveryNotifications(new Set(["fp-1", "fp-2"]), [{ fingerprint: "fp-2" }]);
  check("recovery notification for cleared incident only", rec.length === 1 && rec[0].fingerprint === "fp-1" && rec[0].type === "recovered");
}
// Delivery: dry-run, success, invalid destination, auth failure, timeout
{
  const inc = [{ type: "x", severity: "critical", fingerprint: "f" }];
  const dry = await deliverAlerts(inc, { sinkUrl: "https://sink.invalid/hook", execute: false });
  check("delivery dry-run sends nothing", dry.outcome === "dry-run" && dry.delivered === 0);
  const okFetch = async () => ({ status: 200, text: async () => "{}" });
  const ok = await deliverAlerts(inc, { sinkUrl: "https://sink.invalid/hook", execute: true, fetchImpl: okFetch });
  check("delivery success", ok.outcome === "delivered" && ok.delivered === 1);
  const badFetch = async () => ({ status: 404, text: async () => "not found" });
  const bad = await deliverAlerts(inc, { sinkUrl: "https://sink.invalid/hook", execute: true, fetchImpl: badFetch });
  check("invalid destination -> delivery-failed", bad.outcome === "delivery-failed" && bad.httpStatus === 404);
  const authFetch = async () => ({ status: 401, text: async () => "unauthorized" });
  const auth = await deliverAlerts(inc, { sinkUrl: "https://sink.invalid/hook", execute: true, token: "t", fetchImpl: authFetch });
  check("auth failure -> auth-failed", auth.outcome === "auth-failed");
  const slowFetch = async () => { throw new Error("request timeout"); };
  const slow = await deliverAlerts(inc, { sinkUrl: "https://sink.invalid/hook", execute: true, fetchImpl: slowFetch });
  check("timeout -> timeout outcome", slow.outcome === "timeout");
  const none = await deliverAlerts([], { sinkUrl: "https://sink.invalid/hook", execute: true, fetchImpl: okFetch });
  check("no incidents -> no-alerts", none.outcome === "no-alerts");
}
// Secret redaction
{
  const secret = "sbp_SECRETVALUE_999";
  const out = redact(`leaked ${secret} here`, [secret]);
  check("secret redacted from text", !out.includes(secret) && out.includes("[REDACTED]"));
  const d = await deliverAlerts([{ type: "x", note: secret }], { sinkUrl: "https://sink.invalid/hook", execute: false, secrets: [secret] });
  check("secret redacted from delivery payload", !JSON.stringify(d).includes(secret));
}
// Monitor-down: monitoring failure is loud, never silent-ok
{
  const inc = monitorDownIncident(new Error("db unreachable"), NOW);
  check("monitor-down incident is critical", inc.type === "monitor-down" && inc.severity === "critical");
  const r = await runMonitor({ secrets: {}, fetchImpl: async () => { throw new Error("nope"); }, nowImpl: () => new Date(NOW) });
  check("runMonitor without token -> ok=false + monitor-down", r.ok === false && r.incidents[0].type === "monitor-down");
  const prodRef = ["llicfie", "patzgllmjhzbw"].join("");
  const prodFetch = async (url) => ({
    status: 200,
    text: async () => JSON.stringify(String(url).includes("/projects/") ? { ref: prodRef } : []),
  });
  const r2 = await runMonitor({ secrets: { SUPABASE_ACCESS_TOKEN: "tok" }, fetchImpl: prodFetch, nowImpl: () => new Date(NOW) });
  check("production identity -> monitor-down (fail loud, no silent ok)", r2.ok === false && r2.incidents[0].type === "monitor-down" && /PRODUCTION/.test(r2.incidents[0].lastKnownState));
}
// runMonitor happy path with mocked DB (healthy -> ok, zero incidents)
{
  // Fresh scheduler heartbeat (job created 10m ago) = healthy.
  const rows = [job({ created_at: ago(10), updated_at: ago(5), worker_heartbeat_at: ago(5) })];
  // NOTE: match the identity endpoint precisely — the SQL endpoint
  // (.../projects/<ref>/database/query) also contains "/projects/".
  const fetchImpl = async (url) => {
    const u = String(url);
    const isIdentity = /\/v1\/projects\/[^/]+$/.test(u);
    return { status: 200, text: async () => JSON.stringify(isIdentity ? { ref: "cazdbxxffvdnsdatjsrx", name: "rehearsal" } : rows) };
  };
  const r = await runMonitor({ secrets: { SUPABASE_ACCESS_TOKEN: "tok" }, fetchImpl, nowImpl: () => new Date(NOW), logImpl: () => {} });
  check("runMonitor healthy -> ok=true", r.ok === true && r.incidents.length === 0, JSON.stringify(r.incidents.map((i) => i.type)));
}
// Static safety: read-only, no publish/retry paths
{
  const src = readFileSync(new URL("./monitor.mjs", import.meta.url), "utf8");
  check("monitor never calls claim/enqueue", !src.includes("claim_daily_job") && !src.includes("enqueue_daily_job"));
  check("monitor has no publication writes", !/INSERT INTO public\.daily_content_publications|UPDATE public\.daily_content_publications/.test(src));
  check("monitor has no facebook path", !src.toLowerCase().includes("facebook"));
  const prodRef = ["llicfie", "patzgllmjhzbw"].join("");
  check("monitor contains no production ref literal", !src.includes(prodRef));
  check("thresholds documented", THRESHOLDS.alertCooldownMinutes === 60 && THRESHOLDS.missedJobGraceMinutes === 30);
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
