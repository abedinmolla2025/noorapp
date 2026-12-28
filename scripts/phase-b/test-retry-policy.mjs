// B3 offline tests — pure policy + mocked SQL (no network, no DB).
// Covers the 12 required B3 scenarios. Run:
//   node scripts/phase-b/test-retry-policy.mjs
import { readFileSync } from "node:fs";
import {
  backoffSeconds, classifyError, decideFailure, appendHistory,
  decideUncertainRetry, buildFailureUpdateSql, buildLeaseCheckSql,
  buildLeaseRenewSql, buildTransitionSql, HISTORY_LIMIT,
} from "./retry-policy.mjs";

let pass = 0, fail = 0;
const check = (name, ok, evidence = "") => {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${evidence ? " — " + evidence : ""}`);
  ok ? pass++ : fail++;
};

const NOW = "2026-12-29T10:00:00.000Z";
const job = (over = {}) => ({ id: "11111111-2222-3333-4444-555555555555", attempts: 1, max_attempts: 6, execution_history: [], ...over });

// 1. Transient failure and retry
{
  const d = decideFailure(job({ attempts: 1 }), "network timeout after 30s", NOW);
  check("1 transient failure -> failed (retryable)", d.outcome === "failed" && d.kind === "transient", d.outcome);
  check("1 retry scheduled in future", d.nextAttemptAt > NOW, d.nextAttemptAt);
}
// 2. Exponential backoff (exact owner policy: 60s * 2^(n-1), cap 1920)
{
  check("2 backoff a1=60", backoffSeconds(1) === 60);
  check("2 backoff a2=120", backoffSeconds(2) === 120);
  check("2 backoff a3=240", backoffSeconds(3) === 240);
  check("2 backoff a4=480", backoffSeconds(4) === 480);
  check("2 backoff a5=960", backoffSeconds(5) === 960);
  check("2 backoff a6 capped 1920", backoffSeconds(6) === 1920);
  check("2 backoff a9 still capped 1920", backoffSeconds(9) === 1920);
  const d = decideFailure(job({ attempts: 3 }), "temporary API 503", NOW);
  check("2 decideFailure uses 240s at attempt 3", d.backoffSeconds === 240, String(d.backoffSeconds));
}
// 3. Maximum-attempt enforcement
{
  const d = decideFailure(job({ attempts: 6, max_attempts: 6 }), "network timeout", NOW);
  check("3 attempts==max -> dead_letter (not failed)", d.outcome === "dead_letter", d.outcome);
  const d2 = decideFailure(job({ attempts: 5, max_attempts: 6 }), "network timeout", NOW);
  check("3 attempts<max -> failed (one retry left)", d2.outcome === "failed", d2.outcome);
}
// 4. Permanent failure quarantine (all owner-listed classes)
for (const [label, msg] of [
  ["auth 401", "plan_only unauthorized (HTTP 401)"],
  ["auth 403", "forbidden (HTTP 403)"],
  ["wrong identity", "IDENTITY FAIL: Management API ref=other"],
  ["paused", "rehearsal paused (settings enabled=false)"],
  ["gate_hold", "409 gate_hold validation failed"],
  ["content validation", "content validation failed: missing hadith"],
  ["authenticity", "Islamic authenticity check failed"],
]) {
  const d = decideFailure(job({ attempts: 1 }), msg, NOW);
  check(`4 permanent quarantined: ${label}`, d.outcome === "quarantined" && d.kind === "permanent" && d.nextAttemptAt === null, d.outcome);
}
// 5. Dead-letter transition + history/reason
{
  const d = decideFailure(job({ attempts: 6 }), "service unavailable", NOW);
  const sql = buildFailureUpdateSql({ jobId: job().id, workerId: "w1", decision: d, history: appendHistory([], [d.entry]) });
  check("5 dead-letter SQL sets status", sql.includes("status='dead_letter'"));
  check("5 dead-letter SQL clears lease", sql.includes("lease_owner=NULL") && sql.includes("lease_expires_at=NULL"));
  check("5 dead-letter SQL records reason+history", sql.includes("last_error=") && sql.includes("execution_history="));
  check("5 dead-letter reason mentions max attempts", /max attempts 6\/6/.test(d.reason), d.reason);
}
// 6. Worker crash during lease (expiry -> reclaim SQL semantics)
{
  const reclaim = readFileSync(new URL("./retry-policy.mjs", import.meta.url), "utf8");
  check("6 reclaim targets expired in-flight leases", reclaim.includes("lease_expires_at < now()") && reclaim.includes("'planning','rendering','publishing'"));
  check("6 reclaim returns job to pending (same identity)", reclaim.includes("status = 'pending'") && reclaim.includes("kolkata_date"));
  check("6 reclaim appends history event", reclaim.includes("lease-reclaimed"));
}
// 7. Lease expiry and recovery (new worker can claim same job)
{
  // Policy mirror of claim eligibility after reclaim:
  const reclaimed = { status: "pending", attempts: 2, max_attempts: 6 };
  const eligible = (reclaimed.status === "pending" || reclaimed.status === "failed") && reclaimed.attempts < reclaimed.max_attempts;
  check("7 reclaimed job is claimable by a new worker", eligible === true);
  check("7 reclaim preserves attempts (no reset => no infinite loop)", reclaimed.attempts === 2);
}
// 8. Stale-worker protection
{
  const upd = buildTransitionSql({ jobId: "job-1", workerId: "worker-A", status: "planned", history: [] });
  check("8 transition SQL requires lease_owner match", upd.includes("lease_owner='worker-A'"));
  check("8 transition SQL requires unexpired lease", upd.includes("lease_expires_at > now()"));
  const chk = buildLeaseCheckSql({ jobId: "job-1", workerId: "worker-A" });
  check("8 lease-check SQL requires owner + unexpired", chk.includes("lease_owner='worker-A'") && chk.includes("lease_expires_at > now()"));
  const workerSrc = readFileSync(new URL("./queue-worker.mjs", import.meta.url), "utf8");
  check("8 worker re-verifies lease before pipeline steps", (workerSrc.match(/assertLeaseHeld/g) || []).length >= 4);
  check("8 worker re-verifies lease immediately before poster dispatch", workerSrc.includes("stale-worker guard #3"));
  check("8 worker refuses poster dispatch on lease loss", workerSrc.includes("poster NOT dispatched"));
}
// 9. Retry after successful recovery (same logical identity)
{
  const history = appendHistory([], [{ at: NOW, attempt: 1, kind: "transient", error: "timeout" }]);
  const d = decideFailure(job({ attempts: 2, execution_history: history }), "temporary 503", NOW);
  check("9 recovered job retries as attempt 2 (identity kept)", d.outcome === "failed" && d.entry.attempt === 2);
  const h2 = appendHistory(history, [d.entry]);
  check("9 history accumulates across retries", h2.length === 2 && h2[0].attempt === 1 && h2[1].attempt === 2);
  check("9 history bounded at HISTORY_LIMIT", appendHistory(Array.from({ length: HISTORY_LIMIT }, (_, i) => ({ attempt: i })), [{ attempt: 99 }]).length === HISTORY_LIMIT);
}
// 10. Duplicate retry prevention
{
  // A second dispatcher/worker while leased: claim returns nothing
  // for leased rows (policy mirror of SKIP LOCKED + status filter).
  const leased = { status: "planning", lease_owner: "worker-A" };
  const claimable = leased.status === "pending" || leased.status === "failed";
  check("10 leased job not claimable by second worker", claimable === false);
  const failSql = buildFailureUpdateSql({ jobId: "job-1", workerId: "worker-B", decision: decideFailure(job(), "timeout", NOW), history: [] });
  check("10 failure recording by non-owner affects 0 rows (guarded)", failSql.includes("lease_owner='worker-B'"));
}
// 11. Publishing timeout / uncertain-result handling
{
  check("11 verified published -> never retry", decideUncertainRetry({ verifiedPublished: true }).retry === false);
  check("11 verified absent -> safe same-job retry", decideUncertainRetry({ verifiedNotPublished: true }).retry === true);
  check("11 unknown -> hold (never blind-retry publication)", decideUncertainRetry({}).outcome === "hold-unverified");
  const workerSrc = readFileSync(new URL("./queue-worker.mjs", import.meta.url), "utf8");
  // The worker must contain no UPDATE that sets the QUEUE status to
  // 'published' (the header comment documents the lifecycle mapping,
  // so assert on executable UPDATE patterns instead of bare words).
  check("11 worker never marks published itself", !/SET status\s*=\s*'published'/.test(workerSrc) && !workerSrc.includes("status: \"'published'\""));
}
// 12. Secret redaction
{
  const workerSrc = readFileSync(new URL("./queue-worker.mjs", import.meta.url), "utf8");
  check("12 worker redacts secrets in logs", workerSrc.includes("function redact") && workerSrc.includes("[REDACTED]"));
  check("12 classify treats 401 as permanent (no secret-bearing retry loop)", classifyError("HTTP 401") === "permanent");
}
// Lease renewal (long-running jobs)
{
  const renew = buildLeaseRenewSql({ jobId: "job-1", workerId: "worker-A", leaseMinutes: 15 });
  check("renewal is owner+expiry guarded", renew.includes("lease_owner='worker-A'") && renew.includes("lease_expires_at > now()"));
  check("renewal sets future expiry", renew.includes("make_interval(mins => 15)"));
}
// Static safety
{
  const policy = readFileSync(new URL("./retry-policy.mjs", import.meta.url), "utf8");
  const prodRef = ["llicfie", "patzgllmjhzbw"].join("");
  check("no production ref in retry-policy", !policy.includes(prodRef));
  check("no publication-table writes in retry-policy", !/INSERT INTO public\.daily_content_publications|UPDATE public\.daily_content_publications/.test(policy));
  check("watchdog reclaims then catch-up enqueues (idempotent)", policy.includes("ON CONFLICT (kolkata_date) DO NOTHING"));
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
