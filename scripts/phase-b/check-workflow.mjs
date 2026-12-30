import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../../.github/workflows/phase-b-queue-worker-rehearsal.yml", import.meta.url), "utf8");
const checks = [
  ["workflow_dispatch present", /^  workflow_dispatch:/m.test(src)],
  ["Stage 4 schedule trigger (*/15)", /^  schedule:\s*\n\s+- cron: '\*\/15 \* \* \* \*'$/m.test(src)],
  ["no push trigger", !/^  push:/m.test(src)],
  ["boolean confirm input", /type: boolean/.test(src)],
  ["schedule gate requires exact repository variable and manual confirm", src.includes("github.event_name == 'schedule' && vars.PHASE_B_REHEARSAL_ENABLED == 'true'") && src.includes("github.event_name == 'workflow_dispatch' && inputs.confirm == true")],
  ["schedule ticks pinned dry-run", src.includes("github.event_name == 'schedule' && 'true' || inputs.dry_run")],
  ["concurrency queue max", /queue: max/.test(src) && !/cancel-in-progress: true/.test(src)],
  ["watchdog step identity-asserted", src.includes("run_daily_watchdog") && src.includes("IDENTITY FAIL")],
  ["permissions actions: write scoped", /actions: write/.test(src)],
  ["rehearsal ref hardcoded", src.includes("cazdbxxffvdnsdatjsrx")],
  ["secret names only", src.includes("SUPABASE_ACCESS_TOKEN") && src.includes("REHEARSAL_CRON_SECRET")],
  ["no PROD secret refs", !src.includes("secrets.PROD_")],
  ["worker script invoked", src.includes("scripts/phase-b/queue-worker.mjs")],
  ["no production ref", !src.includes(["llicfie", "patzgllmjhzbw"].join(""))],
];
let fail = 0;
for (const [n, ok] of checks) { console.log((ok ? "PASS" : "FAIL") + " " + n); if (!ok) fail++; }
console.log(fail ? `${fail} FAIL` : "All workflow structure checks PASS");
process.exit(fail ? 1 : 0);
