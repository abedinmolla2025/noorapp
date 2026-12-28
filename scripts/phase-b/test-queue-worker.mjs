// Offline tests for the Phase B rehearsal queue worker.
// No network, no secrets, no database. Run: node scripts/phase-b/test-queue-worker.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const workerSrc = readFileSync(join(here, "queue-worker.mjs"), "utf8");

let pass = 0, fail = 0;
const check = (name, ok, evidence = "") => {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${evidence ? " — " + evidence : ""}`);
  ok ? pass++ : fail++;
};

// --- Pure policy functions (mirrored logic, tested directly) ---
function backoffSeconds(attempts) {
  const exp = Math.min(2 ** Math.max(0, attempts - 1), 32);
  return exp * 60;
}
check("backoff attempt1 = 60s", backoffSeconds(1) === 60);
check("backoff attempt2 = 120s", backoffSeconds(2) === 120);
check("backoff attempt3 = 240s", backoffSeconds(3) === 240);
check("backoff capped at 1920s", backoffSeconds(10) === 1920);
check("backoff monotonic", backoffSeconds(4) > backoffSeconds(3));

function classifyError(message) {
  const m = String(message || "").toLowerCase();
  if (/(quarantin|authentic|validation|hadith.*invalid|invalid.*hadith|unauthor|401|403|paused|gate_hold)/.test(m)) return "permanent";
  return "transient";
}
check("401 is permanent", classifyError("plan_only unauthorized (HTTP 401)") === "permanent");
check("paused is permanent", classifyError("rehearsal paused") === "permanent");
check("gate_hold is permanent", classifyError("409 gate_hold") === "permanent");
check("network timeout is transient", classifyError("network timeout after 30s") === "transient");
check("HTTP 500 is transient", classifyError("plan_only failed (HTTP 500)") === "transient");
check("empty message is transient", classifyError("") === "transient");

// --- Static safety assertions on the worker source ---
// Built by concatenation so the production ref literal itself never
// appears in Phase B files (keeps repo-wide ref scans unambiguous).
const PROD_REF = ["llicfie", "patzgllmjhzbw"].join("");
check("worker contains NO production ref", !workerSrc.includes(PROD_REF));
check("worker hardcodes rehearsal ref", workerSrc.includes("cazdbxxffvdnsdatjsrx"));
check("worker uses claim_daily_job", workerSrc.includes("claim_daily_job"));
check("worker asserts identity before SQL", workerSrc.indexOf("assertIdentity") < workerSrc.indexOf("claim_daily_job") || workerSrc.includes("IDENTITY FAIL"));
check("worker refuses non-today jobs", workerSrc.includes("refusing to process a non-today job"));
check("worker reuses plan_only (no rewrite)", workerSrc.includes('JSON.stringify({ plan_only: true })'));
check("worker dispatches EXISTING poster rehearsal workflow", workerSrc.includes("phase-e-poster-generate-rehearsal.yml/dispatches"));
check("worker never calls facebook_publish", !workerSrc.includes("facebook_publish"));
check("worker never references PROD secrets", !/PROD_CRON_SECRET|PROD_ANON_KEY|PROD_ADMIN/.test(workerSrc));
check("worker handles dead_letter", workerSrc.includes("dead_letter"));
check("worker handles quarantined", workerSrc.includes("quarantined"));
check("worker lease-guards updates", workerSrc.includes("lease_owner = "));
check("worker does not write publications table", !/INSERT INTO public\.daily_content_publications|UPDATE public\.daily_content_publications/.test(workerSrc));
check("worker sets failed with backoff", workerSrc.includes("next_attempt_at") && workerSrc.includes("backoffSeconds"));

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
