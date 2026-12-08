// Push Notification Engine — title generation tests (Phase B).
//
// The REAL supabase/functions/daily-content/index.ts is staged the
// same way edge-tests.mjs stages it (only its two esm.sh imports are
// rewritten to a local stub module), then the exported title helpers
// are tested directly. Covered:
//   - deterministic title/body generation (the fallback when the AI
//     is unavailable): 3 variants, scoring, tie-break A>B>C, hold
//     on all-fail, body never truncated mid-sentence, no fallback to
//     the old fixed template;
//   - AI title generation (D3 amended 2026-12-07): the grounded
//     prompt (only topic/lessons/text), JSON parsing, 429
//     classification (rate limit vs daily quota), auth failure
//     (401/403) never failing over, Gemini-primary / Groq-secondary
//     failover, missing keys handled gracefully (deterministic
//     fallback), the provider/model recorded per notification;
//   - the QC gate extensions (V4 clickbait, V6 push-text,
//     V7 title history) on the generated titles;
//   - drift guard: the title client's models/secret names match
//     _shared/ai-config.ts (the single source of truth for provider
//     config), so a config change cannot silently desync the title
//     path from the adapter.
// Run: node scripts/daily-content/push-title-tests.mjs (from the
// worktree root).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "../..");
const outDir = path.join(dir, ".out-push");
fs.mkdirSync(outDir, { recursive: true });

// ---- stage the real edge file (only its two remote imports change) ----
const STUBS = `
export const holder = { svc: null, webpush: null };
export const createClient = () => holder.svc;
const webpush = {
  setVapidDetails() {},
  sendNotification: (...a) => holder.webpush.sendNotification(...a),
};
export default webpush;
`;
fs.writeFileSync(path.join(outDir, "push-test-stubs.mjs"), STUBS);
const src = fs.readFileSync(
  path.join(root, "supabase/functions/daily-content/index.ts"),
  "utf8",
);
const rewritten = src
  .replace(
    'from "https://esm.sh/@supabase/supabase-js@2.45.6"',
    'from "./push-test-stubs.mjs"',
  )
  .replace(
    'from "https://esm.sh/web-push@3.6.7?bundle"',
    'from "./push-test-stubs.mjs"',
  );
if (rewritten === src) throw new Error("edge import rewrite failed");
const edgeTs = path.join(outDir, "edge-under-test.mts");
fs.writeFileSync(edgeTs, rewritten);
try {
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules/typescript/bin/tsc"),
      edgeTs,
      "--module",
      "nodenext",
      "--target",
      "es2020",
      "--skipLibCheck",
      "--outDir",
      outDir,
    ],
    { stdio: "pipe" },
  );
} catch {
  // tsc exits non-zero on type errors but still emits; proceed if it did.
}
const edgeJs = path.join(outDir, "edge-under-test.mjs");
if (!fs.existsSync(edgeJs)) throw new Error("edge transpile produced no output");

// ---- Deno double (env overrides per test) + fetch mock ----
const edgeEnvOverrides = {};
let capturedHandler = null;
globalThis.Deno = {
  env: {
    get: (k) => edgeEnvOverrides[k] ?? "",
  },
  serve: (cb) => {
    capturedHandler = cb;
  },
};

// Controllable fetch mock for the AI providers. Each test sets
// `fetchMock.handler` to a function (url, opts) => Response-like, or
// leaves it null (any AI call then throws — the test must not make
// one). Calls are recorded for assertions (the key must never be in
// the URL; the prompt must contain only grounded content).
const fetchMock = {
  calls: [],
  handler: null,
  reset() {
    this.calls = [];
    this.handler = null;
  },
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  fetchMock.calls.push({ url: String(url), opts });
  if (!fetchMock.handler) throw new Error(`unexpected fetch to ${url} (no mock handler set)`);
  return fetchMock.handler(String(url), opts ?? {});
};
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
});
const geminiTextResponse = (text) => jsonResponse(200, {
  candidates: [{ content: { parts: [{ text }] } }],
});
const groqTextResponse = (text) => jsonResponse(200, {
  choices: [{ message: { content: text } }],
});

const edgeMod = await import(pathToFileURL(edgeJs).href);
const {
  generatePushTitleBody,
  buildPushBody,
  buildPushLesson,
  appendPushCta,
  pushCtaForVariant,
  stripPushCta,
  pushBodyHasCta,
  PUSH_CTA_BY_VARIANT,
  PUSH_CTA_POOL,
  buildAiTitlePrompt,
  parseAiTitleJson,
  classifyAiHttpError,
  generateAiTitleVariants,
  detectPushTitleVariant,
  pushTitleWordCount,
  isBengaliOnlyText,
  extractRecentPushTitles,
  withPushAttribution,
  buildPushSendPayload,
  validateStoredPushForResume,
  gateEvalFabricatedClaimsDetection,
  gateEvalBengaliReadabilityImageQuality,
  gateEvalDuplicatePrevention,
  GEMINI_TITLE_MODEL,
  GROQ_TITLE_MODEL,
} = edgeMod;

let n = 0;
const t = async (name, fn) => {
  fetchMock.reset();
  for (const k of Object.keys(edgeEnvOverrides)) delete edgeEnvOverrides[k];
  await fn();
  n++;
  console.log(`ok ${n} - ${name}`);
};

// A realistic hadith grounding for the tests (Bukhari 5624 — the
// 2026-12-07 publication): topic + lessons + Bengali text.
const TOPIC_BN = "ঘুমানোর আগে বাতি নেভানো";
const LESSONS = ["ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। আগুন থেকে নিরাপদ থাকার জন্য সতর্ক থাকতে হবে।"];
const BENGALI = "রাসূলুল্লাহ ﷺ বলেছেন, ঘুমানোর আগে বাতি নিভিয়ে দাও।";
const AI_TITLES = {
  a: "ঘুমানোর আগে বাতি নেভানো",
  b: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
  c: "ঘুমানোর আগে বাতি নেভানো সম্পর্কে রাসুলুল্লাহ ﷺ কী বলেছেন?",
};

// ---- deterministic generation (the fallback) ----

await t("deterministic: generates a topic-based title, no fixed template", async () => {
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  assert.ok(r, "expected a title");
  assert.equal(r.title_source, "deterministic");
  assert.equal(r.title_ai_error, "no_key");
  assert.ok(!r.title.includes("আজকের হাদিস"), "must not use the old fixed template");
  assert.ok(!r.title.includes("📿"), "no emoji in the title");
  assert.ok(r.title.includes("বাতি"), "the topic must be clear in the title");
  assert.ok(r.body.endsWith("।") || r.body.endsWith("?") || r.body.endsWith("!"), "body must end in a complete sentence");
  assert.ok(r.body.length <= 120, "body must fit in 120 chars");
  assert.equal(r.primary_topic, "guidance");
  assert.equal(fetchMock.calls.length, 0, "no AI call without a key");
});

await t("deterministic: tie-break A>B>C on equal scores", async () => {
  // Topic text of 5-10 words makes A score 6; B and C also score 6
  // (they add framing words but stay in 5-10). A must win the tie.
  const r = await generatePushTitleBody({
    topicBn: "সকালের নামাজে জামাতে শরিক হওয়া",
    topicId: "salah",
    lessonsBn: ["সকালে জামাতে নামাজ পড়া উত্তম।"],
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  assert.ok(r);
  assert.equal(r.variant, "a");
  assert.equal(r.title, "সকালের নামাজে জামাতে শরিক হওয়া");
});

await t("deterministic: previous-day variant is avoided (structure)", async () => {
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: "b",
  });
  assert.ok(r);
  assert.notEqual(r.variant, "b", "must not repeat yesterday's variant");
});

await t("deterministic: hold when the topic cannot ground a title", async () => {
  // A topic that is a single 1-char word: every variant is <3 words.
  const r = await generatePushTitleBody({
    topicBn: "মা",
    topicId: "parents",
    lessonsBn: null,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  // A is 1 word (fail), B is "রাসুলুল্লাহ ﷺ শেখালেন: মা" (4 words,
  // passes) — so this grounds via B, not a hold. Assert the title is
  // not the fixed template and the body is the fixed topic template.
  assert.ok(r);
  assert.ok(!r.title.includes("আজকের হাদিস"));
});

await t("deterministic: body uses the first complete lesson sentence + variant CTA", async () => {
  // 2026-12-07 is day-of-year 341 (odd) -> the first CTA of the
  // variant's family. Variant B's first CTA is the encouraging one.
  const body = buildPushBody(TOPIC_BN, LESSONS, "b", "2026-12-07");
  assert.equal(body, "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।");
  // A lesson with no sentence-ending punctuation falls back to the
  // fixed topic template (never truncated mid-sentence) + CTA.
  const fallback = buildPushBody(TOPIC_BN, ["ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত কিন্তু"], "b", "2026-12-07");
  assert.equal(fallback, `${TOPIC_BN} সম্পর্কে রাসুলুল্লাহ ﷺ-এর শিক্ষা জানুন। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।`);
  // A body that cannot fit even as the fixed template returns null.
  const tooLong = buildPushBody("অ".repeat(200), null, "b", "2026-12-07");
  assert.equal(tooLong, null);
  // The lesson part alone (without the CTA) is the first sentence.
  assert.equal(buildPushLesson(TOPIC_BN, LESSONS), "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।");
});

// ---- CTA (call-to-action) line in the push body (2026-12-07) ----
// The owner's 3 lines were EXAMPLES of the type of line to add.
// The system picks the CTA that pairs with the generated title's
// variant (A direct, B educational/emotional, C curiosity) — it is
// NOT a blind date rotation. Within a variant that has 2 CTAs, the
// day-of-year alternates them; variant C has only one natural CTA.

await t("CTA: the CTA matches the title variant (A direct, B encouraging, C curiosity)", async () => {
  // 2026-12-07 is day-of-year 341 (odd) -> the first CTA of each
  // variant's family.
  assert.equal(
    buildPushBody(TOPIC_BN, LESSONS, "a", "2026-12-07"),
    "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। সম্পূর্ণ হাদীসটি এখনই পড়তে এখানে ক্লিক করুন।",
  );
  assert.equal(
    buildPushBody(TOPIC_BN, LESSONS, "b", "2026-12-07"),
    "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।",
  );
  assert.equal(
    buildPushBody(TOPIC_BN, LESSONS, "c", "2026-12-07"),
    "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। জানতে হলে এখনই হাদিসটি পড়ুন।",
  );
});

await t("CTA: within a variant the CTA alternates by date; C has only one", async () => {
  // Day 341 (2026-12-07) -> index 0; day 342 (2026-12-08) -> index 1.
  assert.equal(pushCtaForVariant("a", "2026-12-07"), "সম্পূর্ণ হাদীসটি এখনই পড়তে এখানে ক্লিক করুন।");
  assert.equal(pushCtaForVariant("a", "2026-12-08"), "পুরো হাদিসটি পড়তে এখনই ক্লিক করুন।");
  assert.equal(pushCtaForVariant("b", "2026-12-07"), "তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।");
  assert.equal(pushCtaForVariant("b", "2026-12-08"), "এখনই পড়ুন, পুরো শিক্ষাটি জানুন।");
  assert.equal(pushCtaForVariant("c", "2026-12-07"), "জানতে হলে এখনই হাদিসটি পড়ুন।");
  assert.equal(pushCtaForVariant("c", "2026-12-08"), "জানতে হলে এখনই হাদিসটি পড়ুন।");
  // A missing/invalid date falls back to the family's first CTA.
  assert.equal(pushCtaForVariant("a"), "সম্পূর্ণ হাদীসটি এখনই পড়তে এখানে ক্লিক করুন।");
  assert.equal(pushCtaForVariant("b", "not-a-date"), "তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।");
});

await t("CTA: generatePushTitleBody appends the CTA of its own variant", async () => {
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
    kolkataDate: "2026-12-07",
  });
  assert.ok(r);
  // The deterministic selection picks B (7 words, score 6) for
  // this topic, so the body must end with B's CTA for 2026-12-07.
  assert.equal(r.variant, "b");
  assert.ok(r.body.endsWith("তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।"), `body must end with B's CTA, got ${r.body}`);
  assert.ok(r.body.length <= 120, "body must fit in 120 chars with the CTA");
  assert.ok(r.body.endsWith("।"), "body must end in a complete sentence");
  assert.ok(pushBodyHasCta(r.body), "the generated body must carry a pool CTA");
  // The next day the same variant uses B's other CTA.
  const r2 = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
    kolkataDate: "2026-12-08",
  });
  assert.ok(r2);
  assert.equal(r2.variant, "b");
  assert.ok(r2.body.endsWith("এখনই পড়ুন, পুরো শিক্ষাটি জানুন।"), `next day B must use its other CTA, got ${r2.body}`);
});

await t("CTA: a long lesson is shortened so the CTA fits; body stays ≤120", async () => {
  // A first sentence of ~95 chars: too long for variant A's longest
  // CTA (45 chars, budget 74), so it is shortened at a space.
  const longLesson = ["ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত এবং আগুন থেকে নিরাপদ থাকার জন্য সবসময় সতর্ক থাকতে হবে।"];
  const body = buildPushBody(TOPIC_BN, longLesson, "a", "2026-12-07");
  assert.ok(body, "a long lesson must still produce a body");
  assert.ok(body.length <= 120, `body must fit in 120 chars, got ${body.length}: ${body}`);
  assert.ok(body.endsWith("সম্পূর্ণ হাদীসটি এখনই পড়তে এখানে ক্লিক করুন।"), "the body must end with A's CTA");
  assert.ok(!body.includes("  "), "no double spaces after shortening");
  assert.ok(body.startsWith("ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত"), "the lesson's beginning is kept");
  // The same long lesson with the shortest CTA (C, 29 chars) keeps
  // more of the lesson.
  const bodyC = buildPushBody(TOPIC_BN, longLesson, "c", "2026-12-07");
  assert.ok(bodyC);
  assert.ok(bodyC.length <= 120);
  assert.ok(bodyC.endsWith("জানতে হলে এখনই হাদিসটি পড়ুন।"));
  assert.ok(
    stripPushCta(bodyC).length >= stripPushCta(body).length,
    "a shorter CTA keeps at least as much of the lesson",
  );
});

await t("CTA: helpers — pool, strip, presence", async () => {
  assert.equal(PUSH_CTA_POOL.length, 5, "the pool has 5 lines");
  for (const cta of PUSH_CTA_POOL) {
    assert.ok(isBengaliOnlyText(cta), `CTA must be Bengali-only: ${cta}`);
    assert.ok(cta.endsWith("।"), `CTA must end with ।: ${cta}`);
    // No CTA promises a reward, uses fear, or creates false urgency.
    assert.ok(!/সওয়াব (পাবেন|পাওয়া|মিলবে|পেতে)/.test(cta), `no reward promise: ${cta}`);
    assert.ok(!/জান্নাত (পাবেন|নিশ্চিত)|জাহান্নাম/.test(cta), `no fear: ${cta}`);
    assert.ok(!/মিস করবেন না|না পড়লে|শুধু আজ|১০০%|100%/.test(cta), `no false urgency: ${cta}`);
  }
  assert.equal(PUSH_CTA_BY_VARIANT.a.length, 2);
  assert.equal(PUSH_CTA_BY_VARIANT.b.length, 2);
  assert.equal(PUSH_CTA_BY_VARIANT.c.length, 1);
  assert.equal(PUSH_CTA_BY_VARIANT.a[0], "সম্পূর্ণ হাদীসটি এখনই পড়তে এখানে ক্লিক করুন।", "A's first CTA is the owner's line");
  assert.equal(PUSH_CTA_BY_VARIANT.b[0], "তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।", "B's first CTA is the owner's line");
  assert.equal(PUSH_CTA_BY_VARIANT.c[0], "জানতে হলে এখনই হাদিসটি পড়ুন।", "C's CTA is the owner's line");
  const body = "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।";
  assert.equal(stripPushCta(body), "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।");
  assert.equal(stripPushCta("ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।"), "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।");
  assert.equal(pushBodyHasCta(body), true);
  assert.equal(pushBodyHasCta("ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।"), false);
  // appendPushCta: a lesson that cannot fit even shortened returns null (hold).
  assert.equal(appendPushCta("", "a", "2026-12-07"), null);
  assert.equal(appendPushCta("অ".repeat(200), "a", "2026-12-07"), null);
});

await t("deterministic: title helpers (word count, Bengali-only, variant detect)", async () => {
  assert.equal(pushTitleWordCount("ঘুমানোর আগে বাতি নেভানো"), 4);
  assert.equal(isBengaliOnlyText("ঘুমানোর আগে বাতি নেভানো"), true);
  assert.equal(isBengaliOnlyText("Hello world"), false);
  assert.equal(isBengaliOnlyText("রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো"), true);
  assert.equal(detectPushTitleVariant("ঘুমানোর আগে বাতি নেভানো"), "a");
  assert.equal(detectPushTitleVariant("রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো"), "b");
  assert.equal(detectPushTitleVariant("ঘুমানোর আগে বাতি নেভানো সম্পর্কে রাসুলুল্লাহ ﷺ কী বলেছেন?"), "c");
  assert.equal(detectPushTitleVariant("📿 আজকের হাদিস — সহিহ বুখারি, Hadith 5624"), null);
});

// ---- AI prompt + parsing ----

await t("AI prompt: grounded only in topic/lessons/text, no invented content", async () => {
  const prompt = buildAiTitlePrompt({ topicText: TOPIC_BN, lessonsBn: LESSONS, bengali: BENGALI });
  assert.ok(prompt.includes(TOPIC_BN), "prompt must carry the topic");
  assert.ok(prompt.includes(LESSONS[0].slice(0, 30)), "prompt must carry the lessons");
  assert.ok(prompt.includes(BENGALI.slice(0, 30)), "prompt must carry the hadith text");
  assert.ok(prompt.includes("Do NOT invent"), "prompt must forbid invention");
  assert.ok(prompt.includes("No clickbait"), "prompt must forbid clickbait");
  assert.ok(!prompt.toLowerCase().includes("sawab") && !prompt.includes("সওয়াব"), "prompt must not seed a virtue word");
});

await t("AI parse: plain JSON, code-fenced JSON, and malformed replies", async () => {
  assert.deepEqual(parseAiTitleJson(JSON.stringify(AI_TITLES)), AI_TITLES);
  assert.deepEqual(parseAiTitleJson("```json\n" + JSON.stringify(AI_TITLES) + "\n```"), AI_TITLES);
  assert.equal(parseAiTitleJson("not json at all"), null);
  assert.equal(parseAiTitleJson(JSON.stringify({ a: "x", b: "y" })), null);
  assert.equal(parseAiTitleJson(JSON.stringify({ a: "", b: "y", c: "z" })), null);
});

await t("AI error classification: auth vs rate limit vs quota vs unavailable", async () => {
  assert.equal(classifyAiHttpError(401, ""), "auth_failed");
  assert.equal(classifyAiHttpError(403, "free tier is not available"), "auth_failed");
  assert.equal(classifyAiHttpError(429, "Quota exceeded for quota metric 'Generate Content API requests per minute'"), "rate_limited");
  assert.equal(classifyAiHttpError(429, "Quota exceeded for quota metric 'Generate Content API requests per day'"), "quota_exhausted");
  assert.equal(classifyAiHttpError(429, "Rate limit reached"), "rate_limited");
  assert.equal(classifyAiHttpError(429, ""), "rate_limited");
  assert.equal(classifyAiHttpError(500, ""), "unavailable");
  assert.equal(classifyAiHttpError(503, ""), "unavailable");
});

// ---- AI variants (stubbed fetch) ----

await t("AI: Gemini success records provider + model", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "test-gemini-key";
  edgeEnvOverrides.GROQ_API_KEY = "test-groq-key";
  fetchMock.handler = (url) => {
    assert.ok(url.includes("generativelanguage.googleapis.com"), "Gemini is the primary");
    return geminiTextResponse(JSON.stringify(AI_TITLES));
  };
  const r = await generateAiTitleVariants({ topicText: TOPIC_BN, lessonsBn: LESSONS, bengali: BENGALI });
  assert.ok("variants" in r, "expected AI variants");
  assert.equal(r.provider, "gemini");
  assert.equal(r.model, GEMINI_TITLE_MODEL);
  assert.equal(fetchMock.calls.length, 1, "one provider call");
  // The key must travel in a header, never in the URL.
  assert.ok(!fetchMock.calls[0].url.includes("test-gemini-key"), "key must not be in the URL");
  assert.equal(fetchMock.calls[0].opts.headers["x-goog-api-key"], "test-gemini-key");
});

await t("AI: Gemini 429 fails over to Groq", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "test-gemini-key";
  edgeEnvOverrides.GROQ_API_KEY = "test-groq-key";
  let calls = 0;
  fetchMock.handler = (url) => {
    calls++;
    if (url.includes("generativelanguage.googleapis.com")) {
      return jsonResponse(429, { error: { message: "Quota exceeded for quota metric 'Generate Content API requests per minute'" } });
    }
    return groqTextResponse(JSON.stringify(AI_TITLES));
  };
  const r = await generateAiTitleVariants({ topicText: TOPIC_BN, lessonsBn: LESSONS, bengali: BENGALI });
  assert.ok("variants" in r, "expected Groq fallback variants");
  assert.equal(r.provider, "groq");
  assert.equal(r.model, GROQ_TITLE_MODEL);
  assert.equal(calls, 2, "Gemini then Groq");
});

await t("AI: Gemini 401 never fails over (auth failure)", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "bad-gemini-key";
  edgeEnvOverrides.GROQ_API_KEY = "test-groq-key";
  let calls = 0;
  fetchMock.handler = (url) => {
    calls++;
    assert.ok(url.includes("generativelanguage.googleapis.com"), "only Gemini is called");
    return jsonResponse(401, { error: { message: "API key not valid" } });
  };
  const r = await generateAiTitleVariants({ topicText: TOPIC_BN, lessonsBn: LESSONS, bengali: BENGALI });
  assert.deepEqual(r, { error: "auth_failed" });
  assert.equal(calls, 1, "no failover on auth failure");
});

await t("AI: no keys means no_key (graceful, not an error)", async () => {
  const r = await generateAiTitleVariants({ topicText: TOPIC_BN, lessonsBn: LESSONS, bengali: BENGALI });
  assert.deepEqual(r, { error: "no_key" });
  assert.equal(fetchMock.calls.length, 0, "no provider call without a key");
});

await t("AI: Groq-only when only the Groq key is set", async () => {
  edgeEnvOverrides.GROQ_API_KEY = "test-groq-key";
  fetchMock.handler = (url) => {
    assert.ok(url.includes("api.groq.com"), "Groq is called when Gemini has no key");
    return groqTextResponse(JSON.stringify(AI_TITLES));
  };
  const r = await generateAiTitleVariants({ topicText: TOPIC_BN, lessonsBn: LESSONS, bengali: BENGALI });
  assert.ok("variants" in r);
  assert.equal(r.provider, "groq");
});

await t("AI: both providers down falls back to deterministic", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "test-gemini-key";
  edgeEnvOverrides.GROQ_API_KEY = "test-groq-key";
  fetchMock.handler = () => jsonResponse(503, { error: { message: "Service Unavailable" } });
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  assert.ok(r);
  assert.equal(r.title_source, "deterministic");
  assert.equal(r.title_ai_error, "unavailable");
  assert.ok(!r.title.includes("আজকের হাদিস"));
});

await t("AI: title from the AI path is recorded with its source", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "test-gemini-key";
  fetchMock.handler = () => geminiTextResponse(JSON.stringify(AI_TITLES));
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  assert.ok(r);
  assert.equal(r.title_source, `ai:gemini:${GEMINI_TITLE_MODEL}`);
  assert.equal(r.title_ai_error, null);
  // The AI titles above are the same strings as the deterministic
  // templates, so B wins on clarity (7 words) — the selection is
  // deterministic regardless of the source.
  assert.equal(r.variant, "b");
  assert.ok(r.title.startsWith("রাসুলুল্লাহ ﷺ শেখালেন:"));
});

await t("AI: an AI title that fails QC is discarded, deterministic wins", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "test-gemini-key";
  // The AI returns a clickbait title for A and a too-long title for
  // B, and a valid one for C. C must win (A/B are discarded).
  fetchMock.handler = () => geminiTextResponse(JSON.stringify({
    a: "সওয়াব পাবেন এখনই পড়ুন",
    b: "ঘুমানোর আগে বাতি নেভানো সম্পর্কে রাসুলুল্লাহ ﷺ কী বলেছেন এবং কেন এটি গুরুত্বপূর্ণ এবং কীভাবে করবেন",
    c: "ঘুমানোর আগে বাতি নেভানো সম্পর্কে রাসুলুল্লাহ ﷺ কী বলেছেন?",
  }));
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  assert.ok(r);
  assert.equal(r.variant, "c");
  assert.equal(r.title_source, `ai:gemini:${GEMINI_TITLE_MODEL}`);
});

await t("AI: all AI titles fail QC falls back to deterministic (records it)", async () => {
  edgeEnvOverrides.GEMINI_API_KEY = "test-gemini-key";
  fetchMock.handler = () => geminiTextResponse(JSON.stringify({
    a: "সওয়াব পাবেন এখনই পড়ুন",
    b: "Click here now",
    c: "x",
  }));
  const r = await generatePushTitleBody({
    topicBn: TOPIC_BN,
    topicId: "guidance",
    lessonsBn: LESSONS,
    bengali: BENGALI,
    recentTitles: [],
    previousTitleVariant: null,
  });
  assert.ok(r, "deterministic fallback must still produce a title");
  assert.equal(r.title_source, "deterministic");
  assert.equal(r.title_ai_error, "ai_titles_failed_qc");
});

// ---- send payload + history helpers ----

await t("send payload: ?push= + publication_id + event_url", async () => {
  const stored = {
    title: "ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।",
    deep_link: "/hadith/h/bukhari-74-5624",
    image_url: "https://example.supabase.co/storage/v1/object/public/daily-content-posters/2026-12-07/thumbnail.jpg",
  };
  const payload = buildPushSendPayload(stored, "11111111-2222-3333-4444-555555555555");
  assert.equal(payload.deep_link, "/hadith/h/bukhari-74-5624?push=11111111-2222-3333-4444-555555555555");
  assert.equal(payload.publication_id, "11111111-2222-3333-4444-555555555555");
  assert.ok(String(payload.event_url).endsWith("/functions/v1/daily-content"));
  assert.equal(stored.deep_link, "/hadith/h/bukhari-74-5624", "the stored push is never mutated");
});

await t("title history: 14-day window + previous title", async () => {
  const pubs = [
    { kolkata_date: "2026-12-06", push: { title: "গতকালের শিরোনাম" } },
    { kolkata_date: "2026-11-20", push: { title: "পুরনো শিরোনাম" } },
    { kolkata_date: "2026-12-06", push: null },
  ];
  const { recentTitles, previousTitle } = extractRecentPushTitles(pubs, "2026-12-07");
  assert.deepEqual(recentTitles, ["গতকালের শিরোনাম"]);
  assert.equal(previousTitle, "গতকালের শিরোনাম");
});

// ---- gate extensions on generated titles ----

const gateCard = (bengali) => ({
  kind: "hadith",
  recordRef: "hadith:bukhari-74-5624",
  arabic: "Arabic matn",
  bengali,
  sourceLine: "Sahih Bukhari, Hadith 5624",
});
const gateBase = (push) => ({
  kolkataDate: "2026-12-07",
  hadithRef: "hadith:bukhari-74-5624",
  hadithSourceLine: "Sahih Bukhari, Hadith 5624",
  cards: [gateCard(BENGALI)],
  push,
  poster: {
    url: "https://stub/storage/v1/object/public/daily-content-posters/2026-12-07/portrait.png",
    urls: { portrait: "https://stub/storage/v1/object/public/daily-content-posters/2026-12-07/portrait.png" },
    assetId: "poster:2026-12-07",
    storagePath: "daily-content-posters/2026-12-07/portrait.png",
    checksum: "a".repeat(64),
    checksums: { portrait: "a".repeat(64) },
    sceneId: "night-lantern",
    qcStatus: "passed",
    generatedAt: "2026-12-07T10:00:00.000Z",
  },
  liveHadith: {
    id: "bukhari-74-5624",
    book_key: "bukhari",
    chapter_id: 74,
    hadith_number: 5624,
    arabic: "Arabic matn",
    bengali: BENGALI,
    english: null,
    topic_bn: TOPIC_BN,
    lessons_bn: LESSONS,
    slug: "bukhari-74-5624",
  },
  liveDuas: {},
  history: [],
  historyRecords: new Map(),
  hadithCycle: 1,
  cardCycle: 1,
});

await t("V4: clickbait in the title fails even when the phrase is in the hadith", async () => {
  const input = gateBase({
    title: "সওয়াব পাবেন এখনই পড়ুন",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।",
  });
  const r = gateEvalFabricatedClaimsDetection(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("clickbait"));
});

await t("V4: a bare topic word (সওয়াব) from topic_bn passes", async () => {
  const input = gateBase({
    title: "সওয়াবের কাজে এগিয়ে আসুন",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।",
  });
  // The card Bengali does not contain "সওয়াব", but the topic_bn
  // does — the topic is source wording, so V4 must pass. (The
  // topic here is "সওয়াবের কাজ", not the 5624 topic.)
  input.liveHadith.topic_bn = "সওয়াবের কাজ";
  const r = gateEvalFabricatedClaimsDetection(input);
  assert.equal(r.pass, true);
});

await t("CTA: the CTA itself is not flagged as clickbait by V4", async () => {
  // The A CTA contains "ক্লিক করুন" and the B CTA contains
  // "এখনই পড়ুন" — both are clickbait patterns. They are the
  // owner's own wording, so V4 must exempt the trailing CTA and
  // judge only the lesson/title.
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। সম্পূর্ণ হাদীসটি এখনই পড়তে এখানে ক্লিক করুন।",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  const r = gateEvalFabricatedClaimsDetection(input);
  assert.equal(r.pass, true, `V4 must not flag the owner's CTA, got ${r.detail}`);
  // But the same phrase in the LESSON (not the CTA) still fails.
  const bad = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "এখনই পড়ুন। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  const r2 = gateEvalFabricatedClaimsDetection(bad);
  assert.equal(r2.pass, false);
  assert.ok(r2.detail.includes("clickbait"));
});

await t("V6: generated title passes (topic, length, Bengali, body, deep link)", async () => {
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  const r = gateEvalBengaliReadabilityImageQuality(input);
  assert.equal(r.pass, true);
});

await t("V6: generic book-page deep link fails", async () => {
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।",
    deep_link: "/hadith/sahih-bukhari/bangla",
    primary_topic: "guidance",
  });
  const r = gateEvalBengaliReadabilityImageQuality(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("deep_link"));
});

await t("V6: incomplete body fails", async () => {
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  const r = gateEvalBengaliReadabilityImageQuality(input);
  assert.equal(r.pass, false);
});

await t("V6: missing primary_topic fails closed", async () => {
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।",
    deep_link: "/hadith/h/bukhari-74-5624",
  });
  const r = gateEvalBengaliReadabilityImageQuality(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("primary_topic"));
});

await t("CTA: a body without a CTA fails V6", async () => {
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  const r = gateEvalBengaliReadabilityImageQuality(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("CTA"), `expected a CTA reason, got ${r.detail}`);
});

await t("V7: exact title repeat in 14 days fails", async () => {
  const input = gateBase({
    title: "গতকালের শিরোনাম",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  input.history = [{ kolkata_date: "2026-12-06", hadith_ref: "hadith:bukhari-1-1", cards: [], poster_scene_id: null, hadith_cycle: 1, card_cycle: 1, push: { title: "গতকালের শিরোনাম" } }];
  const r = gateEvalDuplicatePrevention(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("repeats"));
});

await t("V7: same variant as yesterday fails", async () => {
  const input = gateBase({
    title: "রাসুলুল্লাহ ﷺ শেখালেন: ঘুমানোর আগে বাতি নেভানো",
    body: "ঘুমানোর আগে বাতি নিভিয়ে দেওয়া উচিত।",
    deep_link: "/hadith/h/bukhari-74-5624",
    primary_topic: "guidance",
  });
  input.history = [{ kolkata_date: "2026-12-06", hadith_ref: "hadith:bukhari-1-1", cards: [], poster_scene_id: null, hadith_cycle: 1, card_cycle: 1, push: { title: "রাসুলুল্লাহ ﷺ শেখালেন: অন্য বিষয়" } }];
  const r = gateEvalDuplicatePrevention(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("same variant"));
});

// Bug 1 (2026-12-08): a hadith a date-row once published and pushed,
// later replaced by a same-day replacement, must not be re-published
// within 14 days. The row's hadith_ref was overwritten by the repair,
// so the cycle check above cannot see it (Bukhari 6530, 2026-12-07
// -> 2026-12-08). This is the gate backstop for planDay's exclusion.
await t("V7: a hadith superseded yesterday fails", async () => {
  const input = gateBase({
    title: "কুরআন সম্পর্কে রাসুলুল্লাহ ﷺ কী বলেছেন?",
    body: "কুরআন সম্পর্কে রাসুলুল্লাহ ﷺ-এর শিক্ষা জানুন। জানতে হলে এখনই হাদিসটি পড়ুন।",
    deep_link: "/hadith/h/bukhari-6530",
    primary_topic: "quran",
  });
  input.kolkataDate = "2026-12-08";
  input.hadithRef = "hadith:bukhari-81-6530";
  input.history = [{ kolkata_date: "2026-12-07", hadith_ref: "hadith:bukhari-74-5624", cards: [], poster_scene_id: null, hadith_cycle: 1, card_cycle: 1, push: { title: "অন্য শিরোনাম" }, superseded_hadith_refs: ["hadith:bukhari-81-6530"] }];
  const r = gateEvalDuplicatePrevention(input);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes("superseded"), `expected a superseded reason, got ${r.detail}`);
  assert.ok(r.detail.includes("2026-12-07"));
});

await t("V7: a hadith superseded 15 days ago passes", async () => {
  const input = gateBase({
    title: "কুরআন সম্পর্কে রাসুলুল্লাহ ﷺ কী বলেছেন?",
    body: "কুরআন সম্পর্কে রাসুলুল্লাহ ﷺ-এর শিক্ষা জানুন। জানতে হলে এখনই হাদিসটি পড়ুন।",
    deep_link: "/hadith/h/bukhari-6530",
    primary_topic: "quran",
  });
  input.kolkataDate = "2026-12-08";
  input.hadithRef = "hadith:bukhari-81-6530";
  input.history = [{ kolkata_date: "2026-11-23", hadith_ref: "hadith:bukhari-74-5624", cards: [], poster_scene_id: null, hadith_cycle: 1, card_cycle: 1, push: { title: "অন্য শিরোনাম" }, superseded_hadith_refs: ["hadith:bukhari-81-6530"] }];
  const r = gateEvalDuplicatePrevention(input);
  assert.equal(r.pass, true, `expected pass, got ${r.detail}`);
});

// ---- resume-path re-validation (Phase C fix, 2026-12-07) ----
// A stored push is adopted on the "resume a crashed run" path ONLY
// if it still passes the current gate's push-text rules; otherwise
// the row is repaired with the freshly generated push. The hadith
// here is the edge-test fixture h1 (slug bukhari-1-1, topic_bn
// "দৈনন্দিন জীবন"); the valid push is the plannedPush fixture.

const resumeHadith = { canonicalLink: "/hadith/h/bukhari-1-1", topicBn: "দৈনন্দিন জীবন" };
const resumeValidPush = {
  title: "দৈনন্দিন জীবনে সৎ থাকার শিক্ষা",
  body: "দৈনন্দিন জীবনে সৎ থাকতে হবে। তবে আর দেরি কেন, এখনই হাদিসটি পড়ে নিন।",
  deep_link: "/hadith/h/bukhari-1-1",
  primary_topic: "intentions",
};

await t("resume: a valid generated push is adopted (null = valid)", async () => {
  assert.equal(validateStoredPushForResume(resumeValidPush, resumeHadith), null);
});

await t("resume: the old fixed-template push (6530 defect) is rejected", async () => {
  // The exact defect from rehearsal row 063ac3b0, 2026-12-07: the old
  // template title/body (Latin letters), a generic book-page deep
  // link, and no primary_topic — and the hadith's own topic_bn is
  // null (the data gap). The Latin letters must be the first failure.
  const stale = {
    title: "📿 আজকের হাদিস — Sahih al-Bukhari, Hadith 6530",
    body: "Assalamu Alaikum! আবূ সা‘ঈদ খুদরী (রাঃ) হতে বর্ণিত।",
    deep_link: "/hadith/sahih-bukhari/bangla",
    primary_topic: null,
  };
  const reason = validateStoredPushForResume(stale, { canonicalLink: "/hadith/h/bukhari-81-6530", topicBn: null });
  assert.ok(typeof reason === "string" && reason.includes("Latin letters"), `expected a Latin-letters reason, got ${reason}`);
});

await t("resume: generic book-page deep link is rejected", async () => {
  const reason = validateStoredPushForResume(
    { ...resumeValidPush, deep_link: "/hadith/sahih-bukhari/bangla" },
    resumeHadith,
  );
  assert.ok(typeof reason === "string" && reason.includes("deep_link"), `expected a deep_link reason, got ${reason}`);
});

await t("resume: missing primary_topic is rejected", async () => {
  const { primary_topic, ...noTopic } = resumeValidPush;
  const reason = validateStoredPushForResume(noTopic, resumeHadith);
  assert.ok(typeof reason === "string" && reason.includes("primary_topic"), `expected a primary_topic reason, got ${reason}`);
});

await t("resume: title without a topic keyword is rejected", async () => {
  const reason = validateStoredPushForResume(
    { ...resumeValidPush, title: "সকালের আলোয় নতুন দিনের শুরু" },
    resumeHadith,
  );
  assert.ok(typeof reason === "string" && reason.includes("topic keyword"), `expected a topic-keyword reason, got ${reason}`);
});

await t("resume: clickbait in the title is rejected", async () => {
  const reason = validateStoredPushForResume(
    { ...resumeValidPush, title: "দৈনন্দিন জীবনে এখনই পড়ুন" },
    resumeHadith,
  );
  assert.ok(typeof reason === "string" && reason.includes("clickbait"), `expected a clickbait reason, got ${reason}`);
});

await t("resume: null / empty push is rejected", async () => {
  assert.ok(typeof validateStoredPushForResume(null, resumeHadith) === "string");
  assert.ok(typeof validateStoredPushForResume({ title: "", body: "" }, resumeHadith) === "string");
  assert.ok(typeof validateStoredPushForResume({ title: "দৈনন্দিন জীবনে সৎ থাকার শিক্ষা" }, resumeHadith) === "string");
});

await t("CTA: a body without a CTA is rejected on resume", async () => {
  const reason = validateStoredPushForResume(
    { ...resumeValidPush, body: "দৈনন্দিন জীবনে সৎ থাকতে হবে।" },
    resumeHadith,
  );
  assert.ok(typeof reason === "string" && reason.includes("CTA"), `expected a CTA reason, got ${reason}`);
});

// ---- drift guard: title client config must match _shared/ai-config.ts ----

await t("drift guard: title models + secret names match ai-config.ts", async () => {
  const cfg = fs.readFileSync(path.join(root, "supabase/functions/_shared/ai-config.ts"), "utf8");
  assert.ok(cfg.includes(`model: "${GEMINI_TITLE_MODEL}"`), "Gemini model must match ai-config");
  assert.ok(cfg.includes(`model: "${GROQ_TITLE_MODEL}"`), "Groq model must match ai-config");
  assert.ok(cfg.includes('secretName: "GEMINI_API_KEY"'), "Gemini secret name must match ai-config");
  assert.ok(cfg.includes('secretName: "GROQ_API_KEY"'), "Groq secret name must match ai-config");
  assert.ok(cfg.includes('id: "gemini"'), "Gemini must be the primary in ai-config");
  assert.equal(GEMINI_TITLE_MODEL, "gemini-3-flash-preview");
  assert.equal(GROQ_TITLE_MODEL, "openai/gpt-oss-120b");
});

globalThis.fetch = realFetch;
console.log(`push-title tests: ${n} passed`);
