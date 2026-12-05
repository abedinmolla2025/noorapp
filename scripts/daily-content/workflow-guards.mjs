import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const FAILURE_CODES = ["poster_hold", "schedule_miss", "gate_hold", "publish_failed"];
const MAX_ADMIN_TOKEN_TTL_SECONDS = 15 * 60;

export function kolkataToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function validateKolkataDate(input, today = kolkataToday()) {
  const value = input === "" || input === undefined || input === null ? today : input;
  if (typeof value !== "string") {
    throw new Error("kolkata_date must be a real calendar date in YYYY-MM-DD format.");
  }

  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (!match) {
    throw new Error("kolkata_date must be a real calendar date in YYYY-MM-DD format.");
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) {
    throw new Error("kolkata_date must be a real calendar date in YYYY-MM-DD format.");
  }

  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) {
    throw new Error("kolkata_date must be a real calendar date in YYYY-MM-DD format.");
  }
  return value;
}

function tokenMatches(value, token) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === token || normalized.startsWith(`${token}:`) || normalized.startsWith(`${token}_`) || normalized.includes(`${token}:`);
}

export function dailyContentFailureCodes(payload) {
  const values = [payload?.reason, payload?.hold, payload?.error, payload?.status];
  if (payload?.alert && typeof payload.alert === "object") values.push(payload.alert.reason);
  if (Array.isArray(payload?.alerts)) {
    for (const alert of payload.alerts) {
      if (alert && typeof alert === "object") values.push(alert.reason);
    }
  }

  const codes = new Set();
  if (values.some((value) => tokenMatches(value, "poster_hold") || tokenMatches(value, "poster_failed") || tokenMatches(value, "quarantined"))) {
    codes.add("poster_hold");
  }
  if (payload?.schedule?.status === "missed" || values.some((value) => {
    const text = String(value ?? "").trim().toLowerCase();
    return text.includes("schedule_miss") || text.includes("schedule miss");
  })) {
    codes.add("schedule_miss");
  }
  if (values.some((value) => tokenMatches(value, "gate_hold"))) codes.add("gate_hold");
  if (values.some((value) => tokenMatches(value, "publish_failed"))) codes.add("publish_failed");
  return FAILURE_CODES.filter((code) => codes.has(code));
}

export function classifyRetryResponse(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Retry response must be a JSON object.");
  }

  const paused = payload.reason === "paused";
  const failureCodes = paused ? [] : dailyContentFailureCodes(payload);
  if (!paused && payload.ok !== true && payload.dry_run !== true && !failureCodes.length) {
    failureCodes.push("business_failure");
  }

  const dispatchPoster = !paused && payload.dry_run !== true && (
    payload.healed === "planned" ||
    ["poster_pending", "poster_failed"].includes(payload.hold)
  );
  return {
    paused,
    dispatchPoster,
    businessFailure: failureCodes.length > 0,
    failureCodes,
  };
}

export function classifyPublishResponse(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Publish response must be a JSON object.");
  }
  const failureCodes = dailyContentFailureCodes(payload);
  if (payload.ok !== true && !failureCodes.length) failureCodes.push("business_failure");
  return {
    success: payload.ok === true && failureCodes.length === 0,
    failureCodes,
    deduped: payload.deduped === true,
  };
}

export function verifyFinalizedPublicationRow(rows, {
  expectedDate,
  expectedStatus = "planned",
  expectedFormats = ["portrait", "square"],
  expectedPageCount = 1,
}) {
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error("Admin readback did not return exactly one publication row.");
  }
  if (expectedStatus !== "planned" && expectedStatus !== "published") {
    throw new Error("Expected publication status is invalid.");
  }
  const row = rows[0];
  if (row?.kolkata_date !== expectedDate) throw new Error("Admin readback returned a different Kolkata date.");
  if (row?.status !== expectedStatus) throw new Error(`Publication status mismatch (expected ${expectedStatus}).`);
  if (row?.poster_qc_status !== "passed") throw new Error("Finalized poster QC is not passed.");
  if (typeof row?.poster_url !== "string" || !row.poster_url.trim()) throw new Error("Finalized poster URL is missing.");
  if (typeof row?.poster_checksum !== "string" || !row.poster_checksum.trim()) throw new Error("Finalized poster checksum is missing.");
  if (row?.poster_asset_id !== `poster:${expectedDate}`) throw new Error("Finalized poster asset ID does not match the date.");
  const expectedStoragePath = `daily-content-posters/${expectedDate}/portrait.png`;
  if (row?.poster_storage_path !== expectedStoragePath) throw new Error("Finalized poster storage path does not match the expected primary asset.");
  if (!Number.isInteger(expectedPageCount) || expectedPageCount < 1 || expectedPageCount > 3) {
    throw new Error("Expected page count must be an integer in 1..3.");
  }
  if (!Array.isArray(expectedFormats) || expectedFormats.length === 0 || expectedFormats.some((format) => !["portrait", "square", "wide", "story"].includes(format))) {
    throw new Error("Expected poster formats are invalid.");
  }
  const urls = row?.poster_urls;
  const checksums = row?.poster_checksums;
  if (!urls || typeof urls !== "object" || Array.isArray(urls) || !checksums || typeof checksums !== "object" || Array.isArray(checksums)) {
    throw new Error("Finalized poster URL/checksum maps are missing or invalid.");
  }
  const expectedKeys = expectedFormats.flatMap((format) => Array.from({ length: expectedPageCount }, (_, i) => i === 0 ? format : `${format}-p${i + 1}`)).sort();
  if (JSON.stringify(Object.keys(urls).sort()) !== JSON.stringify(expectedKeys)
      || JSON.stringify(Object.keys(checksums).sort()) !== JSON.stringify(expectedKeys)) {
    throw new Error("Finalized poster maps are asymmetric, incomplete, or contain unexpected pages.");
  }
  for (const key of expectedKeys) {
    if (typeof urls[key] !== "string" || !urls[key].trim()) throw new Error(`Finalized poster URL is missing for ${key}.`);
    if (typeof checksums[key] !== "string" || !/^[0-9a-f]{64}$/.test(checksums[key])) throw new Error(`Finalized poster checksum is missing or invalid for ${key}.`);
  }
  if (urls.portrait !== row.poster_url || checksums.portrait !== row.poster_checksum) {
    throw new Error("Finalized portrait map does not match the singular poster fields.");
  }

  return {
    kolkata_date: expectedDate,
    status: expectedStatus,
    poster_asset_id: `poster:${expectedDate}`,
    storage_path_matches: true,
    poster_qc_status: "passed",
    poster_scene_id_present: typeof row.poster_scene_id === "string" && row.poster_scene_id.length > 0,
    poster_generated_at_present: typeof row.poster_generated_at === "string" && row.poster_generated_at.length > 0,
  };
}

export async function readPublicationRowAsAdmin({
  fetchImpl = fetch,
  supabaseUrl,
  anonKey,
  adminEmail,
  adminPassword,
  date,
  select = "kolkata_date,status,poster_asset_id,poster_storage_path,poster_url,poster_urls,poster_checksum,poster_checksums,poster_scene_id,poster_qc_status,poster_generated_at",
}) {
  const expectedDate = validateKolkataDate(date, date);
  for (const [name, value] of Object.entries({ supabaseUrl, anonKey, adminEmail, adminPassword })) {
    if (typeof value !== "string" || !value) throw new Error(`Required Admin readback setting is missing: ${name}.`);
  }

  let baseUrl;
  try {
    const parsed = new URL(supabaseUrl);
    if (parsed.protocol !== "https:") throw new Error("scheme");
    baseUrl = parsed.href.replace(/\/+$/, "");
  } catch {
    throw new Error("Supabase URL is invalid.");
  }

  const authResponse = await fetchImpl(`${baseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: anonKey, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  if (!authResponse.ok) throw new Error(`Admin sign-in failed (HTTP ${authResponse.status}).`);
  const authBody = await authResponse.json();
  const adminToken = authBody?.access_token;
  if (typeof adminToken !== "string" || !adminToken) throw new Error("Admin sign-in response did not contain an access token.");
  const expiresIn = Number(authBody?.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > MAX_ADMIN_TOKEN_TTL_SECONDS) {
    throw new Error("Admin readback token expiry is missing or exceeds the 15-minute limit.");
  }

  const query = new URL(`${baseUrl}/rest/v1/daily_content_publications`);
  query.searchParams.set("kolkata_date", `eq.${expectedDate}`);
  query.searchParams.set("select", select);
  const readResponse = await fetchImpl(query, {
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${adminToken}`,
      Accept: "application/json",
    },
  });
  if (!readResponse.ok) throw new Error(`Admin publication readback failed (HTTP ${readResponse.status}).`);
  const rows = await readResponse.json();
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.kolkata_date !== expectedDate) {
    throw new Error("Admin publication readback did not return exactly one row for the requested date.");
  }
  return rows[0];
}

export async function readFinalizedPublicationAsAdmin(options) {
  const row = await readPublicationRowAsAdmin(options);
  return verifyFinalizedPublicationRow([row], {
    expectedDate: options.date,
    expectedStatus: options.expectedStatus ?? "planned",
    expectedFormats: options.expectedFormats ?? ["portrait", "square"],
    expectedPageCount: options.expectedPageCount ?? 1,
  });
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function appendOutput(lines) {
  const text = `${lines.join("\n")}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}

async function main() {
  const command = process.argv[2];
  if (command === "validate-date") {
    const date = validateKolkataDate(process.env.KOLKATA_DATE_INPUT ?? "", kolkataToday());
    appendOutput([`kolkata_date=${date}`]);
    console.log("Kolkata date validated as a real calendar date.");
    return;
  }

  if (command === "read-planned-row") {
    const result = await readFinalizedPublicationAsAdmin({
      supabaseUrl: process.env.PROD_URL,
      anonKey: process.env.PROD_ANON_KEY,
      adminEmail: process.env.PROD_ADMIN_EMAIL,
      adminPassword: process.env.PROD_ADMIN_PASSWORD,
      date: process.env.DATE,
      expectedStatus: process.env.EXPECTED_ROW_STATUS || "planned",
      expectedFormats: (process.env.EXPECTED_FORMATS || "portrait,square").split(",").filter(Boolean),
      expectedPageCount: Number(process.env.EXPECTED_PAGE_COUNT || "1"),
    });
    console.log("ADMIN RLS READBACK VERIFIED (Admin-authenticated; token was not output):");
    console.log(" kolkata_date:", result.kolkata_date);
    console.log(" status:", result.status);
    console.log(" poster_asset_id:", result.poster_asset_id);
    console.log(" poster_storage_path_matches_expected:", result.storage_path_matches);
    console.log(" poster_qc_status:", result.poster_qc_status);
    console.log(" poster_scene_id_present:", result.poster_scene_id_present);
    console.log(" poster_generated_at_present:", result.poster_generated_at_present);
    return;
  }

  if (command === "read-publication") {
    const row = await readPublicationRowAsAdmin({
      supabaseUrl: process.env.PROD_URL,
      anonKey: process.env.PROD_ANON_KEY,
      adminEmail: process.env.PROD_ADMIN_EMAIL,
      adminPassword: process.env.PROD_ADMIN_PASSWORD,
      date: process.env.DATE,
      select: "kolkata_date,id,status,poster_url,poster_qc_status,poster_error,hadith_ref,hadith_source_line,cards,poster_urls,poster_checksums",
    });
    process.stdout.write(JSON.stringify(row));
    return;
  }

  if (command === "classify-retry") {
    const payload = JSON.parse(await readStdin());
    const result = classifyRetryResponse(payload);
    appendOutput([
      `dispatch_poster=${result.dispatchPoster ? "true" : "false"}`,
      `business_failure=${result.businessFailure ? "true" : "false"}`,
      `business_failure_codes=${result.failureCodes.join(",")}`,
    ]);
    if (result.paused) console.log("PAUSED: configured as a normal no-op; nothing retried.");
    else if (result.businessFailure) console.log(`BUSINESS FAILURE (HTTP 200 response): ${result.failureCodes.join(", ")}.`);
    else console.log(`Retry response classified as non-failure; poster_dispatch=${result.dispatchPoster}.`);
    return;
  }

  if (command === "assert-publish") {
    const payload = JSON.parse(await readStdin());
    const result = classifyPublishResponse(payload);
    if (!result.success) {
      console.error(`PUBLISH BUSINESS FAILURE: ${result.failureCodes.join(", ") || "business_failure"}.`);
      process.exitCode = 1;
      return;
    }
    console.log(result.deduped ? "PUBLISH BUSINESS SUCCESS: already published (deduped)." : "PUBLISH BUSINESS SUCCESS: ok=true and no hold/failure code.");
    return;
  }

  throw new Error("Unknown workflow-guard command.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const safeMessage = typeof error?.message === "string" ? error.message : "unknown error";
    console.error(`Daily Content workflow guard failed: ${safeMessage}`);
    process.exitCode = 1;
  });
}
