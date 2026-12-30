import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../../.github/workflows/phase-b-monitor-rehearsal.yml", import.meta.url), "utf8");
const prodRef = ["llicfie", "patzgllmjhzbw"].join("");
const checks = [
  ["workflow_dispatch present", /^  workflow_dispatch:/m.test(src)],
  ["Stage 4 schedule trigger (hourly :07)", /^  schedule:\s*\n\s+- cron: '7 \* \* \* \*'$/m.test(src)],
  ["no push trigger", !/^  push:/m.test(src)],
  ["boolean confirm input", /type: boolean/.test(src)],
  ["schedule gate requires exact repository variable and manual confirm", src.includes("github.event_name == 'schedule' && vars.PHASE_B_REHEARSAL_ENABLED == 'true'") && src.includes("github.event_name == 'workflow_dispatch' && inputs.confirm == true")],
  ["schedule ticks pinned dry-run alerts", src.includes('EXECUTE_ALERTS=$([ "${{ github.event_name }}" = "schedule" ]')],
  ["concurrency queue max", /queue: max/.test(src) && !/cancel-in-progress: true/.test(src)],
  ["rehearsal ref hardcoded", src.includes("cazdbxxffvdnsdatjsrx")],
  ["no production ref", !src.includes(prodRef)],
  ["no PROD secret refs", !src.includes("secrets.PROD_")],
  ["read-only permissions (no actions: write)", /contents: read/.test(src) && !src.includes("actions: write")],
  ["sink secret names only", src.includes("ALERT_SINK_URL") && src.includes("ALERT_SINK_TOKEN")],
  ["monitor script invoked", src.includes("scripts/phase-b/monitor.mjs")],
  ["dry-run by default (execute_alerts input)", src.includes("execute_alerts:")],
];
let fail = 0;
for (const [n, ok] of checks) { console.log((ok ? "PASS" : "FAIL") + " " + n); if (!ok) fail++; }
console.log(fail ? `${fail} FAIL` : "All monitor workflow checks PASS");
process.exit(fail ? 1 : 0);
