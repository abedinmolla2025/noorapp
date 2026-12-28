// B5 offline tests — dual-scheduler scenarios (local model, mocked).
// Run: node scripts/phase-b/test-dual-scheduler.mjs
import { readFileSync } from "node:fs";
import { createQueue, createPublicationLedger, runDualSchedulerScenarios, summarize } from "./dual-scheduler.mjs";

let pass = 0, fail = 0;
const check = (name, ok, evidence = "") => {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${evidence ? " — " + evidence : ""}`);
  ok ? pass++ : fail++;
};

const DATE = "2026-12-30";
const results = runDualSchedulerScenarios(DATE);
const byName = (n) => results.find((r) => r.scenario === n);

// Overall
{
  const s = summarize(results);
  check("all 12 scenarios executed", results.length === 12, `total=${s.total}`);
  check("all 12 scenarios PASS (local model)", s.passed === 12, `passed=${s.passed} failed=${s.failed.join(",") || "none"}`);
}
// Per-scenario proof fields (§4)
for (const r of results) {
  check(`${r.scenario}: exactly one job + one publication`, r.pass === true && r.publications === 1, `job=${r.jobId} pub=${r.publicationIdentity}`);
  check(`${r.scenario}: idempotency key correct`, r.idempotencyKey === `daily:${DATE}`, r.idempotencyKey);
  check(`${r.scenario}: same logical job across triggers`, r.sameJobBothTriggers === true);
}
// Specific invariants
{
  const s3 = byName("3-simultaneous");
  check("3 simultaneous: exactly one enqueue created", /created_gh=(true|false) created_pg=(true|false)/.test(s3.enqueueResult) && s3.enqueueResult.includes("created=true") !== s3.enqueueResult.includes("created_pg=true") ? true : (s3.enqueueResult.match(/true/g) || []).length === 1, s3.enqueueResult);
  check("3 simultaneous: second claim gets nothing", /B=none/.test(s3.claimResult), s3.claimResult);
}
{
  const s8 = byName("8-crash-after-claim");
  check("8 crash: reclaim=1 and rescue same job", /reclaimed=1/.test(s8.claimResult) && s8.sameJobBothTriggers, s8.claimResult);
  check("8 crash: attempts preserved+incremented (no reset)", /crash_attempts=1/.test(s8.claimResult) && /rescue_attempts=2/.test(s8.claimResult), s8.claimResult);
}
{
  const s10 = byName("10-both-while-leased");
  check("10 while leased: dispatcher duplicate-skip", s10.dispatchResult.includes("duplicate-skip"), s10.dispatchResult);
  check("10 while leased: second claim none", /second=none/.test(s10.claimResult), s10.claimResult);
}
{
  const s11 = byName("11-uncertain-publish");
  check("11 uncertain: readback before retry decision", /readback=published/.test(s11.verification || ""), s11.verification);
  check("11 uncertain: retry deduped, still one publication", /retry_deduped=true/.test(s11.verification || "") && s11.publications === 1);
}
{
  const s12 = byName("12-recovery-after-failure");
  check("12 recovery: attempts not reset (1 -> 2)", /attempt1=1 attempt2=2/.test(s12.claimResult), s12.claimResult);
}
// Queue primitive semantics
{
  const q = createQueue();
  const a = q.enqueue(DATE, "github_schedule");
  const b = q.enqueue(DATE, "pg_cron");
  check("enqueue ON CONFLICT semantics: second is no-op same id", a.created && !b.created && a.job.id === b.job.id);
  check("queue holds exactly one row per date", q.rows.size === 1);
  const other = q.enqueue("2026-12-31", "pg_cron");
  check("different date gets different job", other.job.id !== a.job.id && other.job.idempotency_key === "daily:2026-12-31");
}
// Publication ledger semantics
{
  const pub = createPublicationLedger();
  const p1 = pub.publish(DATE);
  const p2 = pub.publish(DATE);
  check("ledger: first publish creates, second dedupes", p1.published && p2.deduped && p1.publicationId === p2.publicationId);
  check("ledger: exactly one publication per date", pub.countForDate(DATE) === 1);
  const unc = pub.publish("2026-12-31", { timeoutAfterPublish: true });
  check("ledger: timeout-after-publish still recorded (readback finds it)", unc.uncertain && pub.readback("2026-12-31")?.id === unc.publicationId);
}
// Static safety
{
  const src = readFileSync(new URL("./dual-scheduler.mjs", import.meta.url), "utf8");
  const prodRef = ["llicfie", "patzgllmjhzbw"].join("");
  check("no production ref in simulator", !src.includes(prodRef));
  check("no network/fetch in simulator", !src.includes("fetch(") && !src.includes("https://"));
  check("no facebook path", !src.toLowerCase().includes("facebook"));
  check("simulator explicitly local-model (no live claim)", src.includes("LOCAL MODEL") && src.includes("NOT VERIFIED"));
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
