import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../../.github/workflows/phase-b-queue-worker-rehearsal.yml", import.meta.url), "utf8");
const checks = [
  ["workflow_dispatch only", /^on:\s*\n\s+workflow_dispatch:/m.test(src)],
  ["no schedule trigger", !/^  schedule:/m.test(src)],
  ["no push trigger", !/^  push:/m.test(src)],
  ["boolean confirm input", /type: boolean/.test(src)],
  ["job gate inputs.confirm == true", src.includes("inputs.confirm == true")],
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
