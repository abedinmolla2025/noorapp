// Cloudflare Pages Function: prerender middleware (issues M-03, M-12, M-17).
//
// Focused port of `api/prerender.js` (Vercel, 3,043 lines) to a Cloudflare
// Pages `_middleware.js`. It serves the SPA shell (`dist/app.html`) with
// route-specific title / description / canonical / OG / Twitter / JSON-LD
// injected — the same meta the Vercel prerender produced — so deep-route
// HTML fetched WITHOUT JavaScript carries correct crawler-visible metadata.
//
// What was ported (the SEO logic):
// - Same route table and title/description formats as api/prerender.js
//   (hub defaults from src/lib/seoStaticCopy.js; surah, chapter, hadith
//   detail, dua, story, quiz and name-detail formats from the handler).
// - Same canonical/OG/JSON-LD shapes (WebSite+Organization graph on every
//   page; BreadcrumbList + Article on detail pages; CollectionPage on hubs;
//   Quiz JSON-LD on quiz detail; DefinedTerm on name detail; hreflang on
//   hadith language routes; route-aware <html lang>).
// - Same gates: D1 noindex on baby-name / 99-names detail pages; D3/D4
//   noindex slugs; allowlist gating for name detail; 404+noindex for
//   unknown detail slugs (surah, hadith, dua, story, quiz, chapter,
//   category); 410 for test story slugs; canonical redirects for legacy
//   routes (mirroring vercel.json/_redirects).
// - Same fail-safe posture: any data failure degrades to the generic or
//   bundled fallback — the middleware never breaks the site (outer catch
//   falls through to the SPA shell via context.next()).
//
// Deliberate differences from the Vercel original (all recorded here):
// 1. SITE_ORIGIN is the explicitly configured production apex origin.
//    Canonical and OG URLs use it on both production and preview; preview
//    responses remain noindexed. Legacy redirects stay on the preview host.
// 2. The bot-facing body is COMPACT, not the Vercel full-body builders:
//    title + description + the real content already fetched for the meta
//    (Arabic text, translation, story excerpt, name meanings) + key links.
//    The acceptance criterion is the META; the full body builders (ayah
//    lists, 20-hadith chapter cards, related-item grids) were not ported.
// 3. No live AlQuran Cloud API fetch for surah detail. The Vercel code
//    fetched full ayah text with an 8s timeout; the port uses the vendored
//    quran-surahs.json (same file the SPA uses for navigation) for the
//    surah meta, so a slow external API can never stall the edge response.
//    Meta is identical; the body is a compact surah header, not full ayahs.
// 4. Unknown ROUTES (no prerender branch, no App.tsx route pattern) get
//    a genuine 404 + noindex from the middleware (Phase 5, M-05) instead
//    of the Vercel 404 page — the body is the app's own "Page not found"
//    copy, injected into the SPA shell so the client still renders the
//    NotFound view. Known SPA routes the prerender does not cover
//    (notably /hadith/sahih-bukhari/:lang/:chapterId/:hadithNumber) pass
//    through to the shell via isKnownSpaRoute(). /admin* and /demo/*
//    still pass through untouched (see 5). Unknown DETAIL slugs (a known
//    route pattern with a nonexistent entity) return 404 + noindex,
//    exactly as the Vercel code did.
// 5. /admin* and /demo/* pass through untouched (the Vercel rewrites sent
//    /admin straight to /app.html, bypassing prerender; /demo routes have
//    no prerender branch and must keep working in the SPA).
// 6. `fs` reads become `env.ASSETS` fetches of the deployed files
//    (/app.html, /data/*.json, /stories.json); `@supabase/supabase-js`
//    becomes plain Supabase REST fetches (same queries, same RLS); the
//    Supabase key is the public publishable key read from env — never
//    hardcoded. If no key is bound, DB-backed meta degrades to the
//    bundled/generic fallback, exactly as the Vercel code degraded on a
//    missing env var.
//
// Web-standard APIs only — no Node APIs, no `process.env`, no secrets.
import { SITE_HOST, SITE_ORIGIN, WWW_HOST } from "../src/lib/site-origin.ts";

// ─── Small helpers (copied from api/prerender.js) ──────────────────────
const esc = (s) => {
  if (!s) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
};

const shortenMetaText = (value, limit) => {
  const text = String(value || "").trim().replace(/\s+/g, " ");
  if (text.length <= limit) return text;
  const clipped = text.slice(0, limit + 1);
  const boundary = clipped.lastIndexOf(" ");
  return (boundary > 25 ? clipped.slice(0, boundary) : clipped.slice(0, limit)).replace(/[\s,;:—–\-|]+$/u, "").trim();
};

const uniqueStoryTitle = (value) => {
  const base = String(value || "Islamic Story")
    .trim()
    .replace(/(?:\s*\|\s*Noor(?:\s*App)?)+$/iu, "")
    .trim();
  return `${base} | Noor`;
};

const isClippedStoryDescription = (value) => {
  const text = String(value || "").trim();
  return /(?:\bstreng|\bstrengthen|\bstrengthens|\bfa|\bf)\.$/iu.test(text);
};

const enrichStoryDescription = (value, title) => {
  const base = String(value || "").trim().replace(/\s+/g, " ");
  const expanded = base.length >= 90
    ? base
    : `${base || title} — read this Islamic story, its lesson and reflection on Noor.`;
  return shortenMetaText(expanded, 160);
};

const cleanStoryText = (value) => {
  let text = typeof value === "string" ? value : "";
  const patterns = [
    /এটি একটি বিস্তারিত ইসলামিক গল্প।[\s\S]*?আল্লাহর প্রতি বিশ্বাস, ধৈর্য এবং ন্যায়বিচারের গুরুত্ব এখানে আরও স্পষ্ট করা হয়েছে।/g,
    /This is a detailed Islamic story\.[\s\S]*?The importance of faith in Allah, patience, and justice has been made clearer here\./gi,
  ];
  for (const pattern of patterns) text = text.replace(pattern, "");
  return text.replace(/\n{3,}/g, "\n\n").trim();
};

const storyMetaDescription = (story, title) => {
  const existing = typeof story.seo?.meta_description === "string" ? story.seo.meta_description.trim() : "";
  if (existing && !/^Can .+ change your heart today\?/i.test(existing) && !/detailed Islamic story|এটি একটি বিস্তারিত ইসলামিক গল্প/i.test(existing)) return existing;
  const content = cleanStoryText(story.content_en || story.content || "");
  const opening = content.split(/\n{2,}/).map((part) => part.trim()).find((part) => part.length >= 45 && !/^(beginning|the test|the lesson)$/i.test(part));
  const description = opening || title;
  return description.length > 160 ? `${description.slice(0, 159).replace(/[\s,;:—-]+$/, "")}…` : description;
};

const normalizeDuaDisplayText = (value) => {
  if (!value) return "";
  const normalized = String(value)
    .replace(/\\+r\\+n/g, "\n")
    .replace(/\\+n/g, "\n")
    .replace(/\\+r/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = normalized.split("\n").map((line) => line.trim()).filter(Boolean);
  const deduped = [];
  for (const line of lines) {
    if (line !== deduped[deduped.length - 1]) deduped.push(line);
  }
  return deduped.join("\n");
};

const formatBanglaPronunciation = (value) => {
  const normalized = normalizeDuaDisplayText(value);
  if (!normalized) return "";
  return normalized.split("\n").map((line) => {
    let formatted = line.trim();
    if (formatted.length >= 60) formatted = formatted.replace(/\s+(ও|এবং)\s+/g, ", $1 ");
    if (!/[।!?]$/u.test(formatted)) formatted += "।";
    return formatted;
  }).join("\n");
};

// ─── Static copy (from src/lib/seoStaticCopy.js — single source of truth
// for the 14 Tier 1 static routes; copied here so this Function has zero
// imports. Keep in sync with that file.) ───────────────────────────────
const SEO_STATIC_COPY = {
  "/99-names": {
    title: "99 Names of Allah — আল্লাহর ৯৯ নাম | Noor",
    description: "Learn the 99 beautiful names (Asma ul Husna) of Allah — আল্লাহ তাআলার ৯৯টি গুণবাচক নাম আরবি, অর্থ ও ফযীলত সহ জানুন।",
  },
  "/about": {
    title: "About Noor — আমাদের সম্পর্কে | Noor",
    description: "Learn about the NOOR app mission & team — ইসলামিক শিক্ষা ও আধুনিক প্রযুক্তি একত্রে আনার আমাদের লক্ষ্য, উদ্দেশ্য ও গল্প।",
  },
  "/baby-names": {
    title: "Muslim Baby Names with Meaning – Islamic Boys & Girls Names (1000+) | Noor",
    description: "Find beautiful Muslim baby names for boys and girls with Arabic spelling and meanings. Browse thousands of Islamic names in Bangla and English on Noor App. ইসলামিক ছেলে ও মেয়েদের সুন্দর নাম অর্থসহ দেখুন।",
  },
  "/calendar": {
    title: "Islamic Calendar — হিজরি ক্যালেন্ডার | Noor",
    description: "Hijri calendar with key Islamic dates — রমজান, ঈদুল ফিতর, ঈদুল আযহা, শবে কদর ও অন্যান্য গুরুত্বপূর্ণ ইসলামিক দিবস দেখুন।",
  },
  "/download": {
    title: "Download Noor App — Install the Web App | Noor",
    description: "Learn how to install Noor as a Progressive Web App on supported devices, with access to Quran, Hadith, prayer times, Dua and Islamic learning tools.",
  },
  "/islamic-app": {
    title: "Islamic App – Quran, Hadith, Dua & Prayer Times",
    description: "Noor brings Quran reading, Hadith, Duas, Prayer Times, Qibla, Islamic calendar and a daily quiz together for Bengali-speaking Muslims.",
  },
  "/prayer-guide": {
    title: "Prayer Guide — নামাজ শিক্ষা | Noor",
    description: "Step-by-step Salah tutorial with illustrations — ওযু, নামাজের নিয়ম, সূরা, দোয়া ও তাশাহহুদ সহ সম্পূর্ণ নামাজ শিক্ষা গাইড।",
  },
  "/prayer-times": {
    title: "Prayer Times — নামাজের সময়সূচী | Noor",
    description: "Accurate daily Salah times for your location — ফজর, যোহর, আসর, মাগরিব ও এশার সঠিক সময় জানুন। Athan alerts & countdown timer included.",
  },
  "/privacy-policy": {
    title: "Privacy Policy — গোপনীয়তা নীতি | Noor",
    description: "NOOR app privacy policy & data protection — আপনার ব্যক্তিগত তথ্যের নিরাপত্তা, সংরক্ষণ ও ব্যবহার সম্পর্কে বিস্তারিত জানুন।",
  },
  "/qibla": {
    title: "Qibla Finder — কিবলার দিক | Noor",
    description: "Find accurate Qibla direction using compass — আপনার বর্তমান অবস্থান থেকে মক্কার কাবা শরীফের সঠিক দিক নির্ণয় করুন।",
  },
  "/quiz": {
    title: "Daily Islamic Quiz — ইসলামিক কুইজ | Noor",
    description: "Test & improve your Islamic knowledge daily — প্রতিদিন ৫টি কুইজে অংশ নিন, স্কোর অর্জন করুন, streak বজায় রাখুন ও নতুন কিছু শিখুন।",
  },
  "/sources": {
    title: "Islamic Sources | Noor",
    description: "Understand the Quran, Hadith and editorial sources used across Noor's Islamic content.",
  },
  "/tasbih": {
    title: "Digital Tasbih — ডিজিটাল তাসবীহ | Noor",
    description: "Beautiful digital Tasbih counter for dhikr — সুবহানাল্লাহ, আলহামদুলিল্লাহ, আল্লাহু আকবার সহজে গণনা করুন। Haptic feedback supported.",
  },
  "/terms": {
    title: "Terms of Service — ব্যবহারের শর্তাবলী | Noor",
    description: "NOOR app terms & conditions — অ্যাপ ব্যবহারের শর্তাবলী, ব্যবহারকারীর দায়িত্ব ও অধিকার সম্পর্কে বিস্তারিত পড়ুন।",
  },
};

// ─── Hadith language meta (from api/prerender.js HADITH_LANG_META) ─────
const HADITH_LANG_META = {
  bangla: { label: "বাংলা", title: "সহিহ বুখারী শরীফ", subtitle: "আরবি + বাংলা অনুবাদ", field: "bengali" },
  english: { label: "English", title: "Sahih Al-Bukhari", subtitle: "Arabic + English Translation", field: "english" },
  urdu: { label: "اردو", title: "صحیح البخاری", subtitle: "عربی + اردو ترجمہ", field: "urdu" },
};
const normalizeHadithLang = (value) => {
  const raw = String(value || "").toLowerCase().trim();
  if (raw === "bn" || raw === "bengali" || raw === "bangla") return "bangla";
  if (raw === "en" || raw === "english") return "english";
  if (raw === "ur" || raw === "urdu") return "urdu";
  return null;
};
const HADITH_CHAPTER_OVERRIDES = {
  38: { bangla: "হাওয়ালা (ঋণ হস্তান্তর)", english: "Transfer of a Debt (Al-Hawaala)", urdu: "حوالہ (قرض کی منتقلی)" },
  82: { bangla: "তাকদির (আল-কদর)", english: "Divine Will (Al-Qadar)", urdu: "تقدیر (القدر)" },
};
const getHadithChapterName = (chapter, lang) => {
  if (!chapter) return { bangla: "কিতাব", english: "Book", urdu: "کتاب" }[lang] || "Book";
  const override = HADITH_CHAPTER_OVERRIDES[Number(chapter.chapter_number)];
  if (override && override[lang]) return override[lang];
  const title = (chapter.title || "").trim();
  if (lang === "bangla") return (chapter.title_bn || "").trim() || title;
  if (lang === "urdu") return (chapter.title_ar || "").trim() || title;
  return title;
};

// ─── Dua category labels (from api/prerender.js CATEGORY_MAP) ──────────
const CATEGORY_MAP = {
  "Balanced Life": "ভারসাম্যপূর্ণ জীবন", "Character": "চরিত্র", "Daily": "দৈনিক",
  "Death": "মৃত্যু", "Evening": "সন্ধ্যা", "Faith": "ঈমান", "Family": "পরিবার",
  "Fasting": "রোজা", "Food": "খাবার", "Forgiveness": "ক্ষমা", "Gratitude": "কৃতজ্ঞতা",
  "Guidance": "হেদায়েত", "Hajj": "হজ", "Healing": "আরোগ্য", "Health": "স্বাস্থ্য",
  "Hereafter": "পরকাল", "Hope": "আশা", "Journey": "সফর", "Justice": "ইনসাফ",
  "Knowledge": "জ্ঞান", "Legacy": "উত্তরাধিকার", "Masjid": "মসজিদ",
  "Morning": "সকাল", "Names of Allah": "✨", "Parents": "পিতা-মাতা",
  "Praise": "🙌", "Promise": "🤝", "Protection": "🛡️", "Quran": "কুরআন",
  "Ramadan": "রমজান", "Remembrance": "📿", "Repentance": "🛐",
  "Responsibility": "📋", "Ruqyah": "🛡️", "Salah": "🛐", "Sleep": "💤",
  "Steadfastness": "⚓", "Submission": "🛐", "Tawhid": "☝️", "Travel": "✈️",
  "Weather": "⛈️", "Wisdom": "💡", "Worship": "🛐", "Wudu": "🚿", "Dua": "🤲",
};
const getCategoryLabel = (cat) => {
  if (!cat) return "সাধারণ";
  return CATEGORY_MAP[cat] || cat;
};
const slugifyCategory = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
// Vercel slugifyCat (api/prerender.js): keeps Bengali chars in the slug.
const slugifyDuaCategory = (c) => String(c || "").toLowerCase().trim().replace(/[^a-z0-9\u0980-\u09FF]+/g, "-").replace(/(^-+|-+$)/g, "");

// ─── Slug helpers (inlined from src/lib/babyNameSlug.js and
// src/lib/allahNameSlug.js — canonical implementations, copied verbatim.) ─
function slugifyBabyName(title) {
  const lowered = String(title || "").trim().toLowerCase();
  const ascii = lowered.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  return ascii.replace(/[^a-z0-9\s-]/g, "").replace(/[\s_]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
}
function assignBabyNameSlugs(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    const base = slugifyBabyName(row && row.title);
    if (!base) continue;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(row);
  }
  const out = new Map();
  for (const [base, group] of groups) {
    const ordered = [...group].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    ordered.forEach((row, i) => { out.set(row.id, i === 0 ? base : `${base}-${i + 1}`); });
  }
  return out;
}
function isValidBabyNameSlugSegment(segment) {
  return typeof segment === "string" && /^[a-z0-9-]{1,80}$/.test(segment);
}
function slugifyAllahName(transliteration) {
  const lowered = String(transliteration || "").trim().toLowerCase();
  const ascii = lowered.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  return ascii.replace(/[^a-z0-9\s-]/g, "").replace(/[\s_]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
}
function assignAllahNameSlugs(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    const base = slugifyAllahName(row && row.transliteration);
    if (!base) continue;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(row);
  }
  const out = new Map();
  for (const [base, group] of groups) {
    const ordered = [...group].sort((a, b) => a.id - b.id);
    ordered.forEach((row, i) => { out.set(row.id, i === 0 ? base : `${base}-${i + 1}`); });
  }
  return out;
}
function isValidAllahNameSlugSegment(segment) {
  return typeof segment === "string" && /^[a-z0-9-]{1,80}$/.test(segment);
}

// ─── Loaders ───────────────────────────────────────────────────────────
function supabaseConfig(env) {
  const url = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "https://llicfiepatzgllmjhzbw.supabase.co").replace(/\/$/, "");
  const key = env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_ANON_KEY || "";
  return { url, key };
}

// Single-row Supabase REST read (maybeSingle semantics). Returns the row or
// null on no-match / no-key / any failure. 5s timeout bounds the edge wait.
async function sbOne(env, table, params) {
  const { url, key } = supabaseConfig(env);
  if (!key) return null;
  try {
    const query = new URLSearchParams({ ...params, limit: "1" });
    const res = await fetch(`${url}/rest/v1/${table}?${query}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  } catch {
    return null;
  }
}

// Multi-row Supabase REST read (one page, up to `limit` rows). [] on failure.
async function sbMany(env, table, params, limit = 1000) {
  const { url, key } = supabaseConfig(env);
  if (!key) return [];
  try {
    const query = new URLSearchParams({ ...params, limit: String(limit) });
    const res = await fetch(`${url}/rest/v1/${table}?${query}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

// Read a deployed static file via the ASSETS binding (falls back to a
// same-origin subrequest if the binding is unavailable). null on failure.
async function readAsset(env, request, path) {
  try {
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(new Request(new URL(path, request.url)));
      if (res.ok) return res;
    }
  } catch { /* fall through to subrequest */ }
  try {
    const res = await fetch(new URL(path, request.url), { signal: AbortSignal.timeout(5000) });
    if (res.ok) return res;
  } catch { /* fall through */ }
  return null;
}
async function readAssetJson(env, request, path) {
  const res = await readAsset(env, request, path);
  if (!res) return null;
  try { return await res.json(); } catch { return null; }
}
async function readAssetText(env, request, path) {
  const res = await readAsset(env, request, path);
  if (!res) return null;
  try { return await res.text(); } catch { return null; }
}

// ─── JSON-LD builders (from api/prerender.js) ──────────────────────────
const breadcrumbJsonLd = (items, origin) => {
  const list = items.map((item, i) => ({
    "@type": "ListItem",
    position: i + 1,
    name: item.label,
    ...(i < items.length - 1 ? { item: `${origin}${item.href}` } : {}),
  }));
  return `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: list,
  })}</script>`;
};
const articleJsonLd = ({ headline, description, image, url, inLanguage = "bn" }, origin) => {
  const article = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: String(headline || "").slice(0, 200),
    description: String(description || "").slice(0, 500),
    inLanguage,
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
    author: { "@type": "Organization", name: "Noor", url: origin },
    publisher: {
      "@type": "Organization",
      name: "Noor",
      url: origin,
      logo: { "@type": "ImageObject", url: `${origin}/logo.png` },
    },
  };
  if (image) article.image = image;
  return `<script type="application/ld+json">${JSON.stringify(article)}</script>`;
};
const collectionJsonLd = ({ name, description, url }, origin) => {
  return `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name,
    description: String(description || "").slice(0, 500),
    url,
    inLanguage: ["en", "bn"],
    publisher: { "@id": `${origin}/#organization` },
  })}</script>`;
};
const structuredData = (description, origin) => {
  const graph = [
    {
      "@type": "WebSite",
      "@id": `${origin}/#website`,
      url: origin,
      name: "Noor Islamic App",
      description,
      inLanguage: ["en", "bn"],
      publisher: { "@id": `${origin}/#organization` },
    },
    {
      "@type": "Organization",
      "@id": `${origin}/#organization`,
      url: origin,
      name: "Noor Islamic App",
      description: "Free Quran, Hadith, Dua, prayer times and Islamic learning tools.",
    },
  ];
  return `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c")}</script>`;
};
const quizStructuredData = (record, canonical) => {
  const questionText = [record.question_bn, record.question_en].filter(Boolean).join(" / ");
  const answerBn = Array.isArray(record.options_bn) ? record.options_bn[record.correct_answer] : null;
  const answerEn = Array.isArray(record.options_en) ? record.options_en[record.correct_answer] : null;
  const answerText = [answerBn, answerEn].filter(Boolean).join(" / ");
  if (!questionText || !answerText) return "";
  const data = {
    "@context": "https://schema.org",
    "@type": "Quiz",
    "@id": `${canonical}#quiz`,
    url: canonical,
    name: questionText,
    about: { "@type": "Thing", name: record.category || "Islamic studies" },
    educationalAlignment: [{
      "@type": "AlignmentObject",
      alignmentType: "educationalSubject",
      targetName: `Islamic studies — ${record.category || "General"}`,
    }],
    hasPart: [{
      "@type": "Question",
      eduQuestionType: "Flashcard",
      text: questionText,
      acceptedAnswer: { "@type": "Answer", text: answerText },
    }],
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;
};

// Visible breadcrumb trail with real crawlable links (bot-facing).
const breadcrumbMarkup = (items) => {
  const links = items.map((item, i) => {
    const isLast = i === items.length - 1;
    const sep = i > 0 ? `<span class="mx-2 text-muted-foreground/60">/</span>` : "";
    return `${sep}${isLast
      ? `<span class="text-foreground font-medium" aria-current="page">${esc(item.label)}</span>`
      : `<a class="text-muted-foreground hover:text-primary hover:underline" href="${esc(item.href)}">${esc(item.label)}</a>`}`;
  }).join("");
  return `<nav aria-label="Breadcrumb" class="mb-4 text-sm"><div class="flex flex-wrap items-center">${links}</div></nav>`;
};

// Route-aware <html lang> (from api/prerender.js getHtmlLang).
const getHtmlLang = (routePath) => {
  if (routePath === "/dua" || routePath.startsWith("/hadith/sahih-bukhari/bangla")) return "bn";
  if (routePath.startsWith("/stories/") && !routePath.startsWith("/stories/category/")) return "bn";
  if (routePath.startsWith("/hadith/sahih-bukhari/urdu")) return "ur";
  return "en";
};

// Crawler-visible hreflang for hadith language variants (only on 200s).
const getHreflangTags = (routePath, origin) => {
  const m = routePath.match(/^\/hadith\/sahih-bukhari\/(bangla|english|urdu)(\/chapter-\d+)?$/);
  if (!m) return "";
  const suffix = m[2] || "";
  return [
    `<link rel="alternate" hreflang="bn" href="${origin}/hadith/sahih-bukhari/bangla${suffix}" data-rh="true" />`,
    `<link rel="alternate" hreflang="en" href="${origin}/hadith/sahih-bukhari/english${suffix}" data-rh="true" />`,
    `<link rel="alternate" hreflang="ur" href="${origin}/hadith/sahih-bukhari/urdu${suffix}" data-rh="true" />`,
    `<link rel="alternate" hreflang="x-default" href="${origin}/hadith/sahih-bukhari/english${suffix}" data-rh="true" />`,
  ].join("\n    ");
};

const getOgType = (canonical) => {
  let pathname = "/";
  try { pathname = new URL(canonical).pathname.replace(/\/$/, "") || "/"; } catch { /* keep / */ }
  const websiteRoutes = new Set(["/", "/quran", "/hadith", "/dua", "/stories", "/quiz", "/about", "/sources", "/settings", "/notifications", "/sitemap", "/calendar", "/download", "/islamic-app", "/prayer-guide", "/prayer-times", "/privacy-policy", "/qibla", "/tasbih", "/terms", "/contact"]);
  return websiteRoutes.has(pathname) ? "website" : "article";
};

// Inject route meta + compact body into the SPA shell (from
// api/prerender.js inject()). Strips the shell's generic tags first so
// exactly one title/canonical/OG set is present.
const PRERENDER_CRITICAL_STYLES = '<link rel="stylesheet" href="/noor-critical.css" media="print" onload="this.media=\'all\'" />';

function markNoorPrerenderFallback(body) {
  return body.replace(/<(main|div)\b[^>]*>/i, (openingTag) => {
    const marker = /\bdata-noor-prerender-fallback\b/i;
    if (marker.test(openingTag)) {
      return openingTag.replace(
        /\bdata-noor-prerender-fallback(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/i,
        'data-noor-prerender-fallback="true"',
      );
    }
    return openingTag.replace(/\/?>$/, (ending) => ` data-noor-prerender-fallback="true"${ending}`);
  });
}

function inject(html, { title, description, canonical, ogImage, body, extraStructuredData = "", robots = "index,follow", htmlLang = "en", hreflangTags = "", origin }) {
  let cleanHtml = html
    .replace(/<title[^>]*>[\s\S]*?<\/title>/gi, "")
    .replace(/<meta\s+(name|property)=["'](description|og:type|og:title|og:description|og:url|og:image|og:image:secure_url|og:image:type|og:image:width|og:image:height|og:image:alt|twitter:title|twitter:description|twitter:image|twitter:card)["'][^>]*>/gi, "")
    .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "")
    .replace(/<link\s+rel=["']alternate["']\s+hreflang=[^>]*>/gi, "");
  cleanHtml = cleanHtml.replace(/<html(\s+[^>]*)?>/i, `<html lang="${htmlLang}">`);
  const criticalStylesTag = /<link\b(?=[^>]*\brel=["']stylesheet["'])(?=[^>]*\bhref=["']\/noor-critical\.css(?:[?#][^"']*)?["'])[^>]*>/i.test(cleanHtml)
    ? []
    : [PRERENDER_CRITICAL_STYLES];
  const newTags = [
    ...criticalStylesTag,
    structuredData(description, origin),
    extraStructuredData,
    ...(hreflangTags ? [hreflangTags] : []),
    `<title data-rh="true">${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}" data-rh="true" />`,
    `<link rel="canonical" href="${esc(canonical)}" data-rh="true" />`,
    `<meta name="robots" content="${esc(robots)}" data-rh="true" />`,
    `<meta property="og:type" content="${getOgType(canonical)}" data-rh="true" />`,
    `<meta property="og:title" content="${esc(title)}" data-rh="true" />`,
    `<meta property="og:description" content="${esc(description)}" data-rh="true" />`,
    `<meta property="og:url" content="${esc(canonical)}" data-rh="true" />`,
    `<meta property="og:image" content="${esc(ogImage)}" data-rh="true" />`,
    `<meta property="og:image:secure_url" content="${esc(ogImage)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:title" content="${esc(title)}" data-rh="true" />`,
    `<meta name="twitter:description" content="${esc(description)}" data-rh="true" />`,
    `<meta name="twitter:image" content="${esc(ogImage)}" data-rh="true" />`,
    `<meta name="twitter:card" content="summary_large_image" data-rh="true" />`,
  ];
  cleanHtml = cleanHtml.replace("<head>", `<head>\n    ${newTags.join("\n    ")}`);
  const fallbackBody = markNoorPrerenderFallback(body);
  let finalHtml = cleanHtml.replace(/<div\s+id=["']root["'][^>]*>[\s\S]*?<\/div>/i, `<div id="root">${fallbackBody}</div>`);
  const cleaned = finalHtml.trim();
  if (cleaned.toLowerCase().startsWith("<!doctype")) return cleaned;
  return "<!DOCTYPE html>\n" + cleaned;
}

const CUSTOM_STYLES = `
      <style>
        .font-bangla { font-family: 'Noto Sans Bengali', 'Hind Siliguri', sans-serif !important; }
        .font-bangla-serif { font-family: 'Noto Serif Bengali', serif !important; }
        .font-arabic { font-family: 'Scheherazade New', 'Amiri', serif !important; }
        [dir="rtl"] { text-align: right; }
      </style>
    `;

// ─── Route resolution ──────────────────────────────────────────────────
// resolveRoute returns either { passthrough: true } (hand off to the SPA /
// the next Function via context.next()) or a full meta object:
//   { status, title, description, canonical, ogImage, body,
//     robots?, htmlLang?, hreflangTags?, extraStructuredData?, storyOgImage? }
const DEFAULT_TITLE = "Noor – Prayer Times, Quran & More";
const DEFAULT_DESC = "Your essential Islamic app — prayer times, Quran reading, Hadith, Dua, Qibla direction and Islamic learning tools.";
const DEFAULT_OG = (origin) => `${origin}/og-image.png`;

// Legacy canonical redirects (vercel.json + _redirects). The middleware
// returns them itself (belt-and-braces alongside the _redirects 301s).
const CANONICAL_REDIRECTS = new Map([
  ["/names", "/baby-names"],
  ["/support", "/contact"],
  ["/data-sources", "/sources"],
  ["/privacy", "/privacy-policy"],
  ["/hadith/bukhari", "/hadith/sahih-bukhari"],
  ["/bukhari", "/hadith/sahih-bukhari"],
  ["/sahih-al-bukhari", "/hadith/sahih-bukhari"],
  ["/dua/surah-an-naas", "/dua/surah-an-nas"],
]);

// D1/D3/D4 noindex slug lists (public/noindex-slugs.json). Cached per
// request in the loader (each request calls it at most once per family).
async function getNoindexSlugs(env, request) {
  const data = (await readAssetJson(env, request, "/data/noindex-slugs.json")) || {};
  return {
    duas: new Set((data.duas || []).map((s) => String(s))),
    stories: new Set((data.stories || []).map((s) => String(s))),
    hadiths: new Set((data.hadiths || []).map((s) => String(s))),
  };
}

async function resolveRoute(env, request, origin, routePath, redirectOrigin = origin) {
  const decodedPath = decodeURIComponent(routePath);

  // ── Legacy canonical redirects ─────────────────────────────────────
  const redirect = CANONICAL_REDIRECTS.get(decodedPath);
  if (redirect) return { redirect: `${redirectOrigin}${redirect}` };
  // Legacy /sahih-al-bukhari/:lang → /hadith/sahih-bukhari/:lang (M-13).
  // Canonical langs redirect as-is; aliases (bn/bengali/en/ur) redirect
  // to their canonical form via normalizeHadithLang. Unknown values fall
  // through to the genuine 404 below.
  const sahihLang = decodedPath.match(/^\/sahih-al-bukhari\/([^/]+)$/);
  if (sahihLang) {
    const lang = normalizeHadithLang(sahihLang[1]);
    if (lang) return { redirect: `${redirectOrigin}/hadith/sahih-bukhari/${lang}` };
  }

  const ogDefault = DEFAULT_OG(origin);

  // ── Homepage ───────────────────────────────────────────────────────
  if (routePath === "/") {
    let ogImage = ogDefault;
    // Daily poster OG image (validated: Supabase daily-content-posters PNG
    // only) — same rule as the Vercel handler; fails safe to the default.
    try {
      const poster = await sbOne(env, "daily_content_publications", {
        select: "image_url",
        status: "eq.published",
        order: "created_at.desc",
      });
      const u = (poster && poster.image_url) || "";
      if (u.startsWith("https://") && u.includes("/storage/v1/object/public/daily-content-posters/") && u.toLowerCase().includes(".png")) {
        ogImage = u;
      }
    } catch { /* keep default */ }
    return {
      status: 200,
      title: "Noor Islamic App — Quran, Hadith, Dua & Prayer Times",
      description: "Read Quran with Bengali translation, Sahih al-Bukhari Hadith, daily Duas, accurate prayer times and Qibla direction — all free on Noor.",
      canonical: `${origin}/`,
      ogImage,
      body: `<main class="mx-auto max-w-5xl px-4 py-10" data-noor-home-fallback="true">
        <h1 class="text-4xl font-bold">Noor Islamic App — Quran, Hadith, Dua &amp; Prayer Times</h1>
        <p class="mt-4 text-lg text-muted-foreground">Read Quran with Bengali translation, Sahih al-Bukhari Hadith, daily Duas, accurate prayer times and Qibla direction — all free on Noor.</p>
        <nav class="mt-6 flex flex-wrap gap-4" aria-label="Main">
          <a class="underline" href="/quran">Quran Reader</a>
          <a class="underline" href="/hadith">Hadith Collections</a>
          <a class="underline" href="/dua">Duas &amp; Supplications</a>
          <a class="underline" href="/stories">Islamic Stories</a>
          <a class="underline" href="/prayer-times">Prayer Times</a>
          <a class="underline" href="/qibla">Qibla Finder</a>
        </nav>
      </main>`,
    };
  }

  // ── Tier 1 static routes ───────────────────────────────────────────
  const staticCopy = SEO_STATIC_COPY[routePath];
  if (staticCopy) {
    const isQuizHub = routePath === "/quiz";
    return {
      status: 200,
      title: staticCopy.title,
      description: staticCopy.description,
      canonical: `${origin}${routePath}`,
      ogImage: ogDefault,
      extraStructuredData: isQuizHub
        ? collectionJsonLd({ name: "Noor Islamic Quiz", description: staticCopy.description, url: `${origin}/quiz` }, origin)
        : "",
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(staticCopy.title.split(" | ")[0])}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(staticCopy.description)}</p>
      </main>`,
    };
  }

  // ── Quran hub ──────────────────────────────────────────────────────
  if (routePath === "/quran") {
    const surahs = (await readAssetJson(env, request, "/data/quran-surahs.json")) || [];
    const links = surahs.map((s) =>
      `<li><a class="underline" href="/quran/${s.number}">${esc(s.englishName || "")} — ${esc(s.name || "")}</a></li>`).join("");
    return {
      status: 200,
      title: "Quran Reader — পবিত্র কুরআন | Noor",
      description: "Read all 114 Surahs of the Holy Quran with Arabic text and Bengali translation.",
      canonical: `${origin}/quran`,
      ogImage: ogDefault,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">Quran Reader — পবিত্র কুরআন</h1>
        <p class="mt-4 text-lg text-muted-foreground">Read all 114 Surahs of the Holy Quran with Arabic text and Bengali translation.</p>
        <ul class="mt-6 grid gap-2 sm:grid-cols-2">${links}</ul>
      </main>`,
    };
  }

  // ── Quran surah detail ─────────────────────────────────────────────
  const surahMatch = routePath.match(/^\/quran\/(\d+)(?:\/(\d+))?$/);
  if (surahMatch) {
    const surahNumber = Number(surahMatch[1]);
    const ayahId = surahMatch[2] || null;
    if (!Number.isInteger(surahNumber) || surahNumber < 1 || surahNumber > 114) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Surah not found | Noor",
        description: "This Surah could not be found. Browse all 114 Surahs of the Holy Quran on Noor.",
        canonical: `${origin}/quran`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Surah not found</h1><p class="mt-4"><a class="underline" href="/quran">Browse all 114 Surahs</a></p></main>`,
      };
    }
    // Surah meta from the vendored quran-surahs.json (the file the SPA
    // uses for navigation), falling back to the DB, then to the generic
    // default title — same failure behaviour as the Vercel handler.
    let surah = null;
    const vendored = (await readAssetJson(env, request, "/data/quran-surahs.json")) || [];
    surah = vendored.find((s) => Number(s.number) === surahNumber) || null;
    if (!surah) {
      const row = await sbOne(env, "quran_surahs", {
        select: "number,english_name,arabic_name,total_ayahs,english_translation,revelation_type",
        number: `eq.${surahNumber}`,
      });
      if (row) {
        surah = { number: row.number, englishName: row.english_name, name: row.arabic_name, numberOfAyahs: row.total_ayahs, englishNameTranslation: row.english_translation, revelationType: row.revelation_type };
      }
    }
    const title = surah
      ? shortenMetaText(`Surah ${surah.englishName} (${surah.name}) — বাংলা অর্থ ও আরবি | Noor`, 70)
      : DEFAULT_TITLE;
    const description = surah
      ? shortenMetaText(`Read Surah ${surah.englishName}, the ${surah.numberOfAyahs}-verse chapter of the Holy Quran, with Arabic text and Bengali translation on Noor.`, 160)
      : DEFAULT_DESC;
    const canonical = `${origin}/quran/${surahNumber}`;
    const prev = surahNumber > 1 ? `<a class="underline" href="/quran/${surahNumber - 1}">← Previous Surah</a>` : "";
    const next = surahNumber < 114 ? `<a class="underline" href="/quran/${surahNumber + 1}">Next Surah →</a>` : "";
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup([
          { label: "Home", href: "/" },
          { label: "Quran", href: "/quran" },
          { label: surah ? `Surah ${surah.englishName}` : `Surah ${surahNumber}`, href: `/quran/${surahNumber}` },
        ])}
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
        <p class="mt-4 text-sm text-muted-foreground">${ayahId ? `Verse ${ayahId} of Surah ${surahNumber}.` : ""}</p>
        <nav class="mt-6 flex gap-4">${prev}${next}</nav>
      </main>`,
    };
  }

  // ── Hadith hub ─────────────────────────────────────────────────────
  if (routePath === "/hadith") {
    return {
      status: 200,
      title: "Hadith Collections — হাদিস সংকলন | Noor",
      description: "Read Sahih al-Bukhari online with Arabic text and translations in Bangla, English & Urdu on Noor. More Hadith collections planned.",
      canonical: `${origin}/hadith`,
      ogImage: ogDefault,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">Hadith Collections — হাদিস সংকলন</h1>
        <p class="mt-4 text-lg text-muted-foreground">Read Sahih al-Bukhari online with Arabic text and translations in Bangla, English &amp; Urdu on Noor. More Hadith collections planned.</p>
        <nav class="mt-6 flex flex-wrap gap-4"><a class="underline" href="/hadith/sahih-bukhari">Sahih Al-Bukhari</a></nav>
      </main>`,
    };
  }

  // ── Sahih Bukhari language root ────────────────────────────────────
  if (routePath === "/hadith/sahih-bukhari") {
    return {
      status: 200,
      title: "Sahih Al-Bukhari — বাংলা, English ও اردو | Noor",
      description: "Read Sahih Al-Bukhari in Bengali, English and Urdu with Arabic text on Noor.",
      canonical: `${origin}/hadith/sahih-bukhari`,
      ogImage: ogDefault,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">Sahih Al-Bukhari</h1>
        <p class="mt-4 text-lg text-muted-foreground">Read Sahih Al-Bukhari in Bengali, English and Urdu with Arabic text on Noor.</p>
        <nav class="mt-6 flex flex-wrap gap-4">
          <a class="underline" href="/hadith/sahih-bukhari/bangla">বাংলা</a>
          <a class="underline" href="/hadith/sahih-bukhari/english">English</a>
          <a class="underline" href="/hadith/sahih-bukhari/urdu">اردو</a>
        </nav>
      </main>`,
    };
  }

  // ── Hadith language root / chapter ─────────────────────────────────
  const hadithLangMatch = routePath.match(/^\/hadith\/sahih-bukhari\/([^/]+)(?:\/([^/]+))?$/);
  if (hadithLangMatch) {
    const lang = normalizeHadithLang(hadithLangMatch[1]);
    if (!lang) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Hadith language not found | Noor",
        description: "This Hadith language could not be found. Read Sahih Al-Bukhari in Bengali, English and Urdu on Noor.",
        canonical: `${origin}/hadith/sahih-bukhari`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Hadith language not found</h1><p class="mt-4"><a class="underline" href="/hadith/sahih-bukhari">Browse Sahih Al-Bukhari</a></p></main>`,
      };
    }
    const meta = HADITH_LANG_META[lang];
    const chapterToken = hadithLangMatch[2] || null;
    const chapterMatch = chapterToken ? chapterToken.match(/^(?:chapter-)?(\d+)$/) : null;
    const chapterId = chapterMatch ? Number(chapterMatch[1]) : null;
    const langRootCanonical = `${origin}/hadith/sahih-bukhari/${lang}`;
    // Numeric chapter token: chapter page (bounded DB read).
    if (chapterId !== null) {
      const chapter = await sbOne(env, "hadith_chapters", {
        select: "chapter_number,title,title_bn,title_ar",
        chapter_number: `eq.${chapterId}`,
      });
      if (!chapter || chapterId < 1 || chapterId > 97) {
        return {
          status: 404, robots: "noindex,nofollow",
          title: "Hadith chapter not found | Noor",
          description: "This Hadith chapter could not be found. Browse Sahih Al-Bukhari chapters on Noor.",
          canonical: langRootCanonical,
          ogImage: ogDefault,
          body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Hadith chapter not found</h1><p class="mt-4"><a class="underline" href="${langRootCanonical}">Browse Sahih Al-Bukhari</a></p></main>`,
        };
      }
      const chapterName = getHadithChapterName(chapter, lang);
      const chapterOrdinal = chapter.chapter_number;
      const title = shortenMetaText(`${chapterName} (${chapterOrdinal}) — ${meta.label} | Noor`, 70);
      const description = shortenMetaText(`Read ${chapterName}, chapter ${chapterId} of Sahih Al-Bukhari in ${meta.label}, with Arabic Hadith and translation on Noor.`, 160);
      const canonical = `${origin}/hadith/sahih-bukhari/${lang}/chapter-${chapterId}`;
      const noindex = (await getNoindexSlugs(env, request)).hadiths.has(`chapter-${chapterId}`);
      // Bounded chapter body: first 20 hadith rows (DB only). Real column
      // names: arabic / bengali / english / urdu, chapter_id (not
      // chapter_number) — verified against api/prerender.js.
      const rows = await sbMany(env, "hadiths", {
        select: "id,chapter_id,hadith_number,arabic,bengali,english,urdu",
        chapter_id: `eq.${chapterId}`,
        order: "hadith_number.asc",
      }, 20);
      const hadithList = rows.map((h) => {
        const text = lang === "bangla" ? (h.bengali || "") : lang === "urdu" ? (h.urdu || "") : (h.english || "");
        return `<li class="border-t py-4"><p class="font-arabic text-xl" dir="rtl" lang="ar">${esc(h.arabic || "")}</p><p class="mt-2">${esc(String(text).slice(0, 500))}</p><p class="mt-1 text-sm text-muted-foreground">Hadith ${esc(h.hadith_number ?? "")}</p></li>`;
      }).join("");
      return {
        status: 200,
        title, description, canonical, ogImage: ogDefault,
        robots: noindex ? "noindex,nofollow" : "index,follow",
        htmlLang: lang === "bangla" ? "bn" : lang === "urdu" ? "ur" : "en",
        hreflangTags: getHreflangTags(routePath, origin),
        extraStructuredData: breadcrumbJsonLd([
          { label: "Home", href: "/" },
          { label: "Hadith", href: "/hadith" },
          { label: "Sahih Al-Bukhari", href: "/hadith/sahih-bukhari" },
          { label: meta.title, href: langRootCanonical },
          { label: `${chapterName} (${chapterOrdinal})`, href: canonical },
        ], origin),
        body: `<main class="mx-auto max-w-5xl px-4 py-10">
          ${breadcrumbMarkup([
            { label: "Home", href: "/" },
            { label: "Hadith", href: "/hadith" },
            { label: "Sahih Al-Bukhari", href: "/hadith/sahih-bukhari" },
            { label: meta.title, href: langRootCanonical },
            { label: `${chapterName} (${chapterOrdinal})`, href: canonical },
          ])}
          <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
          <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
          <ul class="mt-6">${hadithList || `<li class="text-muted-foreground">Hadiths load in the Noor app.</li>`}</ul>
        </main>`,
      };
    }
    // Non-numeric chapter token or no token: language root (chapter list).
    const chapters = await sbMany(env, "hadith_chapters", {
      select: "chapter_number,title,title_bn,title_ar",
      order: "chapter_number.asc",
    }, 100);
    const chapterLinks = chapters.map((c) => {
      const name = getHadithChapterName(c, lang);
      return `<li><a class="underline" href="/hadith/sahih-bukhari/${lang}/chapter-${c.chapter_number}">${esc(name)}</a></li>`;
    }).join("");
    const title = shortenMetaText(`${meta.title} — ${meta.label} | Noor`, 70);
    const description = shortenMetaText(`${meta.title} ${meta.subtitle}. Browse Hadith chapters with Arabic text and translation on Noor.`, 160);
    return {
      status: 200, title, description,
      canonical: `${origin}/hadith/sahih-bukhari/${lang}`,
      ogImage: ogDefault,
      htmlLang: lang === "bangla" ? "bn" : lang === "urdu" ? "ur" : "en",
      hreflangTags: getHreflangTags(routePath, origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(meta.title)} — ${esc(meta.label)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
        <ul class="mt-6 grid gap-2 sm:grid-cols-2">${chapterLinks || `<li class="text-muted-foreground">Chapters load in the Noor app.</li>`}</ul>
      </main>`,
    };
  }

  // ── Hadith detail /hadith/h/:slug (M-17: real title, not "Noor | Noor")
  // Real column names verified against api/prerender.js: arabic / bengali /
  // english / urdu, chapter_id, book_key ("bukhari" → "Sahih Al-Bukhari").
  const hadithDetailMatch = routePath.match(/^\/hadith\/h\/([^/]+)$/);
  if (hadithDetailMatch) {
    const slug = hadithDetailMatch[1];
    const row = await sbOne(env, "hadiths", {
      select: "id,slug,book_key,chapter_id,hadith_number,arabic,bengali,english,urdu,topic_bn,explanation_bn",
      slug: `eq.${slug}`,
    });
    if (!row) {
      return {
        status: 404, robots: "noindex,follow",
        title: "Hadith not found | Noor",
        description: "The requested hadith could not be found.",
        canonical: `${origin}/hadith/sahih-bukhari`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Hadith not found</h1><p class="mt-4"><a class="underline" href="/hadith">Browse hadith collections</a></p></main>`,
      };
    }
    const noindex = (await getNoindexSlugs(env, request)).hadiths.has(slug);
    const label = row.book_key === "bukhari" ? "Sahih Al-Bukhari" : String(row.book_key || "Hadith");
    const number = row.hadith_number ?? row.id;
    const heading = `${label} — Hadith ${number}`;
    const title = shortenMetaText(`${heading} | অর্থ ও ব্যাখ্যা | Noor`, 70);
    const description = shortenMetaText(
      (row.explanation_bn && row.explanation_bn.replace(/\s+/g, " ").trim()) ||
      (row.bengali && row.bengali.replace(/\s+/g, " ").trim()) ||
      `${heading} এর আরবি, বাংলা অনুবাদ ও ব্যাখ্যা পড়ুন।`,
      160
    );
    const canonical = `${origin}/hadith/h/${slug}`;
    const breadcrumbs = [
      { label: "Home", href: "/" },
      { label: "Hadith", href: "/hadith" },
      { label: label, href: "/hadith/sahih-bukhari" },
      { label: `Hadith ${number}`, href: `/hadith/h/${slug}` },
    ];
    // Prev/next neighbours (same book_key, hadith_number ordering, slug
    // IS NOT NULL) — same semantics as the SPA HadithDetailPage.
    const [prev, next] = await Promise.all([
      sbOne(env, "hadiths", {
        select: "slug,hadith_number",
        book_key: `eq.${row.book_key}`,
        hadith_number: `lt.${number}`,
        "slug": "not.is.null",
        order: "hadith_number.desc",
      }),
      sbOne(env, "hadiths", {
        select: "slug,hadith_number",
        book_key: `eq.${row.book_key}`,
        hadith_number: `gt.${number}`,
        "slug": "not.is.null",
        order: "hadith_number.asc",
      }),
    ]);
    const prevNextNav = `<nav aria-label="Hadith navigation" class="mt-8 grid grid-cols-2 gap-3">${
      prev ? `<a class="underline" href="/hadith/h/${prev.slug}">← Previous Hadith ${esc(prev.hadith_number)}</a>` : "<span></span>"
    }${
      next ? `<a class="underline text-right" href="/hadith/h/${next.slug}">Next Hadith ${esc(next.hadith_number)} →</a>` : "<span></span>"
    }</nav>`;
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      robots: noindex ? "noindex,nofollow" : "index,follow",
      htmlLang: "bn",
      extraStructuredData:
        breadcrumbJsonLd(breadcrumbs, origin) + "\n" +
        articleJsonLd({ headline: title, description, image: ogDefault, url: canonical }, origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup(breadcrumbs)}
        <p class="text-sm font-semibold uppercase tracking-widest">${esc(label)}</p>
        <h1 class="mt-2 text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
        <section class="mt-6">
          <p class="font-arabic text-2xl leading-relaxed" dir="rtl" lang="ar">${esc(row.arabic || "")}</p>
          ${row.bengali ? `<p class="mt-4 font-bangla text-lg">${esc(row.bengali)}</p>` : ""}
          ${row.english ? `<p class="mt-4">${esc(row.english)}</p>` : ""}
          ${row.topic_bn ? `<p class="mt-4 text-sm font-medium">${esc(row.topic_bn)}</p>` : ""}
          ${row.explanation_bn ? `<p class="mt-4 text-muted-foreground">${esc(row.explanation_bn)}</p>` : ""}
          <p class="mt-4 text-sm text-muted-foreground">${esc(label)} — Hadith ${esc(number)}</p>
        </section>
        ${prevNextNav}
      </main>`,
    };
  }

  // ── Other /hadith/:bookId (single segment, not covered above) ───────
  const hadithBookMatch = routePath.match(/^\/hadith\/([^/]+)$/);
  if (hadithBookMatch) {
    return {
      status: 200,
      robots: "noindex,nofollow",
      title: "Hadith collection not yet available | Noor",
      description: "This Hadith collection is not yet available on Noor. Browse Sahih Al-Bukhari instead.",
      canonical: `${origin}/hadith/sahih-bukhari`,
      ogImage: ogDefault,
      body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Hadith collection not yet available</h1><p class="mt-4"><a class="underline" href="/hadith/sahih-bukhari">Browse Sahih Al-Bukhari</a></p></main>`,
    };
  }

  return null;
}

// ─── Route resolution, part 2: Dua / Stories / Quiz / Names / misc ────
// (Kept separate from resolveRoute only for file-size manageability; the
// onRequest handler below calls resolveRoute first, then this.)
async function resolveRouteRest(env, request, origin, routePath) {
  const ogDefault = DEFAULT_OG(origin);

  // ── Dua hub ────────────────────────────────────────────────────────
  if (routePath === "/dua") {
    // Live category list (same query as the Vercel handler) for crawler
    // links to /dua/category/*; fails safe to an empty list.
    const cats = await sbMany(env, "admin_content", {
      select: "category",
      "content_type": "in.(dua,Dua)",
      status: "eq.published",
    }, 1000);
    const categories = [...new Set((cats || []).map((d) => d.category))].filter(Boolean);
    const catLinks = categories.map((cat) =>
      `<li><a class="underline" href="/dua/category/${slugifyDuaCategory(cat)}">${esc(getCategoryLabel(cat))}</a></li>`).join("");
    return {
      status: 200,
      title: "Duas & Supplications — দোয়া সমূহ | Noor",
      description: "দৈনন্দিন জীবনের প্রয়োজনীয় দোয়া ও জিকিরসমূহ আরবি, বাংলা উচ্চারণ ও অর্থসহ পড়ুন।",
      canonical: `${origin}/dua`,
      ogImage: ogDefault,
      extraStructuredData: collectionJsonLd({ name: "Noor Duas", description: "দৈনন্দিন জীবনের প্রয়োজনীয় দোয়া ও জিকিরসমূহ আরবি, বাংলা উচ্চারণ ও অর্থসহ পড়ুন।", url: `${origin}/dua` }, origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">Duas &amp; Supplications — দোয়া সমূহ</h1>
        <p class="mt-4 text-lg text-muted-foreground">দৈনন্দিন জীবনের প্রয়োজনীয় দোয়া ও জিকিরসমূহ আরবি, বাংলা উচ্চারণ ও অর্থসহ পড়ুন।</p>
        <ul class="mt-6 grid gap-2 sm:grid-cols-3">${catLinks}</ul>
      </main>`,
    };
  }

  // ── Dua category ───────────────────────────────────────────────────
  // Validated against the LIVE category list (Vercel parity), so a
  // Bengali category value matches too; falls back to CATEGORY_MAP keys
  // when the DB is unreachable.
  const duaCatMatch = routePath.match(/^\/dua\/category\/([^/]+)$/);
  if (duaCatMatch) {
    const slug = decodeURIComponent(duaCatMatch[1]).toLowerCase();
    const liveCats = await sbMany(env, "admin_content", {
      select: "category",
      "content_type": "in.(dua,Dua)",
      status: "eq.published",
    }, 1000);
    const liveCategories = [...new Set((liveCats || []).map((d) => d.category))].filter(Boolean);
    const candidates = liveCategories.length ? liveCategories : Object.keys(CATEGORY_MAP);
    const key = candidates.find((c) => slugifyDuaCategory(c) === slug || slugifyCategory(c) === slug);
    if (!key) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Dua category not found | Noor",
        description: "This Dua category could not be found. Browse all Duas on Noor.",
        canonical: `${origin}/dua`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Dua category not found</h1><p class="mt-4"><a class="underline" href="/dua">Browse all Duas</a></p></main>`,
      };
    }
    const catLabel = getCategoryLabel(key);
    const title = `${catLabel} দোয়া সমূহ | Noor`;
    const description = `${catLabel} বিষয়ক দোয়াসমূহ আরবি, বাংলা উচ্চারণ ও অর্থসহ পড়ুন।`;
    const canonical = `${origin}/dua/category/${slug}`;
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      extraStructuredData: breadcrumbJsonLd([
        { label: "Home", href: "/" },
        { label: "Duas", href: "/dua" },
        { label: catLabel, href: `/dua/category/${slug}` },
      ], origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup([
          { label: "Home", href: "/" },
          { label: "Duas", href: "/dua" },
          { label: catLabel, href: `/dua/category/${slug}` },
        ])}
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
      </main>`,
    };
  }

  // ── Dua detail ─────────────────────────────────────────────────────
  const duaMatch = routePath.match(/^\/dua\/([^/]+)$/);
  if (duaMatch) {
    const slug = decodeURIComponent(duaMatch[1]);
    const row = await sbOne(env, "admin_content", {
      select: "*",
      slug: `eq.${slug}`,
      "content_type": "in.(dua,Dua)",
    });
    const published = row && (row.status === "published" || row.is_published === true || (!row.status && row.is_published === undefined));
    if (!row || !published) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Dua not found | Noor",
        description: "This Dua could not be found. Browse all Duas on Noor.",
        canonical: `${origin}/dua`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Dua not found</h1><p class="mt-4"><a class="underline" href="/dua">Browse all Duas</a></p></main>`,
      };
    }
    const noindex = (await getNoindexSlugs(env, request)).duas.has(slug);
    const titleCandidate = (row.title || "").trim();
    const titleWithReference = row.reference ? `${titleCandidate} (${row.reference})` : titleCandidate;
    const title = `${titleWithReference} — বাংলা অর্থ ও আরবি টেক্সট | Noor`;
    const explanation = (row.explanation_bn || "").replace(/\s+/g, " ").trim();
    const description = shortenMetaText(
      explanation || (row.content || "").replace(/\s+/g, " ").trim() ||
      "দৈনন্দিন জীবনের প্রয়োজনীয় দোয়া ও জিকিরসমূহ আরবি, বাংলা উচ্চারণ ও অর্থসহ পড়ুন।",
      160
    );
    const canonical = `${origin}/dua/${slug}`;
    const seo = row.seo || {};
    const ogCandidates = [
      seo.open_graph && seo.open_graph["og:image"],
      seo.og_image, seo.image, row.og_image_url, row.image_url,
    ].filter(Boolean);
    let ogImage = `${origin}/og-dua.png`;
    for (const c of ogCandidates) {
      const s = String(c);
      const usable = s.startsWith("http://") || s.startsWith("https://") || s.startsWith("/");
      const legacy = s.includes("/assets/og-images/") || s.includes("yourwebsite.com");
      if (usable && !legacy) { ogImage = s.startsWith("/") ? `${origin}${s}` : s; break; }
    }
    const category = (row.category || "").trim();
    const breadcrumbs = [
      { label: "Home", href: "/" },
      { label: "Duas", href: "/dua" },
    ];
    if (category) breadcrumbs.push({ label: getCategoryLabel(category), href: `/dua/category/${slugifyCategory(category)}` });
    breadcrumbs.push({ label: titleCandidate, href: `/dua/${slug}` });
    const arabic = normalizeDuaDisplayText(row.content_arabic || row.content);
    const pronunciation = formatBanglaPronunciation(row.content_bn);
    const translation = normalizeDuaDisplayText(row.translation_bn);
    return {
      status: 200, title, description, canonical, ogImage,
      robots: noindex ? "noindex,nofollow" : "index,follow",
      htmlLang: "bn",
      extraStructuredData:
        breadcrumbJsonLd(breadcrumbs, origin) + "\n" +
        articleJsonLd({ headline: title, description, image: ogImage, url: canonical }, origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup(breadcrumbs)}
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        ${arabic ? `<p class="mt-6 font-arabic text-2xl leading-relaxed" dir="rtl" lang="ar">${esc(arabic)}</p>` : ""}
        ${pronunciation ? `<p class="mt-4 font-bangla text-lg">${esc(pronunciation)}</p>` : ""}
        ${translation ? `<p class="mt-4">${esc(translation)}</p>` : ""}
        ${explanation ? `<p class="mt-4 text-muted-foreground">${esc(explanation)}</p>` : ""}
        ${row.reference ? `<p class="mt-4 text-sm text-muted-foreground">Reference: ${esc(row.reference)}</p>` : ""}
      </main>`,
    };
  }

  // ── Stories hub ────────────────────────────────────────────────────
  if (routePath === "/stories") {
    const bundled = (await readAssetJson(env, request, "/stories.json")) || [];
    const links = bundled.map((s) =>
      `<li><a class="underline" href="/stories/${s.slug}">${esc(s.title_bn || s.title_en || s.slug)}</a></li>`).join("");
    return {
      status: 200,
      title: "ইসলামিক গল্প — Islamic Stories | Noor",
      description: "নবীদের জীবনী, সাহাবীদের গল্প ও ঈমানদীপ্ত শিক্ষণীয় ইসলামিক গল্প পড়ুন — Read inspiring Islamic stories of the Prophets, Sahaba and lessons of faith on Noor.",
      canonical: `${origin}/stories`,
      ogImage: ogDefault,
      extraStructuredData: collectionJsonLd({ name: "Noor Islamic Stories", description: "নবীদের জীবনী, সাহাবীদের গল্প ও ঈমানদীপ্ত শিক্ষণীয় ইসলামিক গল্প পড়ুন।", url: `${origin}/stories` }, origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">ইসলামিক গল্প — Islamic Stories</h1>
        <p class="mt-4 text-lg text-muted-foreground">নবীদের জীবনী, সাহাবীদের গল্প ও ঈমানদীপ্ত শিক্ষণীয় ইসলামিক গল্প পড়ুন।</p>
        <ul class="mt-6 grid gap-2 sm:grid-cols-2">${links}</ul>
      </main>`,
    };
  }

  // ── Stories category ───────────────────────────────────────────────
  const storyCatMatch = routePath.match(/^\/stories\/category\/([^/]+)$/);
  if (storyCatMatch) {
    const slug = decodeURIComponent(storyCatMatch[1]).toLowerCase();
    const bundled = (await readAssetJson(env, request, "/stories.json")) || [];
    const categories = [...new Set(bundled.map((s) => String(s.category || "")).filter(Boolean))];
    const matched = categories.find((c) => slugifyCategory(c) === slug || c.toLowerCase() === slug);
    if (!matched) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Story category not found | Noor",
        description: "This story category could not be found. Browse all Islamic stories on Noor.",
        canonical: `${origin}/stories`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Story category not found</h1><p class="mt-4"><a class="underline" href="/stories">Browse all stories</a></p></main>`,
      };
    }
    const catLabel = getCategoryLabel(matched);
    const title = uniqueStoryTitle(`${catLabel} — Islamic Stories | Noor`);
    const description = `Read ${catLabel.toLowerCase()} on Noor.`;
    const canonical = `${origin}/stories/category/${slug}`;
    const links = bundled.filter((s) => String(s.category || "") === matched).map((s) =>
      `<li><a class="underline" href="/stories/${s.slug}">${esc(s.title_bn || s.title_en || s.slug)}</a></li>`).join("");
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      extraStructuredData: breadcrumbJsonLd([
        { label: "Home", href: "/" },
        { label: "Stories", href: "/stories" },
        { label: catLabel, href: `/stories/category/${slug}` },
      ], origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup([
          { label: "Home", href: "/" },
          { label: "Stories", href: "/stories" },
          { label: catLabel, href: `/stories/category/${slug}` },
        ])}
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
        <ul class="mt-6 grid gap-2 sm:grid-cols-2">${links}</ul>
      </main>`,
    };
  }

  // ── Story detail ───────────────────────────────────────────────────
  const storyMatch = routePath.match(/^\/stories\/([^/]+?)(?:\/trailer)?$/);
  if (storyMatch) {
    const slug = decodeURIComponent(storyMatch[1]);
    // Test slugs are removed pages (Vercel: 410).
    if (slug === "test-story-manus" || slug.startsWith("test-")) {
      return {
        status: 410, robots: "noindex,nofollow",
        title: "Page removed | Noor",
        description: "This page has been removed. Browse all Islamic stories on Noor.",
        canonical: `${origin}/stories`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Page removed</h1><p class="mt-4"><a class="underline" href="/stories">Browse all stories</a></p></main>`,
      };
    }
    // Bundled first, then the DB (same order as the Vercel handler).
    const bundled = (await readAssetJson(env, request, "/stories.json")) || [];
    let story = bundled.find((s) => s.slug === slug) || null;
    let storyTitle = "";
    let storyContent = "";
    let storySeo = {};
    let storyOg = "";
    if (story) {
      storyTitle = story.title_bn || story.title_en || story.title || slug;
      storyContent = cleanStoryText(story.content_bn || story.content_en || story.content || "");
      storySeo = story.seo || {};
      storyOg = story.og_image_url || "";
    } else {
      const row = await sbOne(env, "admin_content", {
        select: "*",
        slug: `eq.${slug}`,
        "content_type": "in.(story,Story)",
      });
      const published = row && (row.status === "published" || row.is_published === true || (!row.status && row.is_published === undefined));
      if (row && published) {
        storyTitle = row.title_bn || row.title || slug;
        storyContent = cleanStoryText(row.content_bn || row.content_en || row.content || "");
        storySeo = row.seo || {};
        storyOg = row.og_image_url || "";
        story = { slug, title_bn: storyTitle, reference: row.reference, source: row.source };
      }
    }
    if (!story) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: uniqueStoryTitle("Story not found | Noor"),
        description: "This story could not be found. Browse all Islamic stories on Noor.",
        canonical: `${origin}/stories`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Story not found</h1><p class="mt-4"><a class="underline" href="/stories">Browse all stories</a></p></main>`,
      };
    }
    const noindex = (await getNoindexSlugs(env, request)).stories.has(slug);
    const title = uniqueStoryTitle(storySeo.title || storyTitle);
    const rawDesc = storySeo.meta_description || storyMetaDescription(story, title);
    const description = isClippedStoryDescription(rawDesc) ? enrichStoryDescription(rawDesc, title) : rawDesc;
    const canonical = `${origin}/stories/${slug}`;
    const { url: sbUrl } = supabaseConfig(env);
    const ogImage = storyOg ||
      (storySeo.open_graph && storySeo.open_graph["og:image"]) ||
      `${sbUrl}/storage/v1/object/public/og-images/stories/${slug}.webp`;
    const breadcrumbs = [
      { label: "Home", href: "/" },
      { label: "Stories", href: "/stories" },
      { label: title.replace(/ \| Noor$/, ""), href: `/stories/${slug}` },
    ];
    return {
      status: 200, title, description, canonical, ogImage,
      robots: noindex ? "noindex,nofollow" : "index,follow",
      htmlLang: "bn",
      storyOgImage: ogImage,
      extraStructuredData:
        breadcrumbJsonLd(breadcrumbs, origin) + "\n" +
        articleJsonLd({ headline: title, description, image: ogImage, url: canonical }, origin),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup(breadcrumbs)}
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
        ${storyContent ? `<article class="mt-6 font-bangla text-lg leading-relaxed whitespace-pre-line">${esc(storyContent.slice(0, 4000))}</article>` : ""}
        ${story.reference ? `<p class="mt-6 text-sm text-muted-foreground">Source: ${esc(story.reference)}</p>` : ""}
      </main>`,
    };
  }

  // ── Quiz detail ────────────────────────────────────────────────────
  const quizMatch = routePath.match(/^\/quiz\/([^/]+)$/);
  if (quizMatch) {
    const id = decodeURIComponent(quizMatch[1]);
    const record = await sbOne(env, "quiz_questions", {
      select: "id,question_bn,question_en,options_bn,options_en,correct_answer,explanation_bn,explanation_en,category,verification_status,is_active",
      id: `eq.${id}`,
    });
    const eligible = record && record.is_active !== false &&
      ["verified", "verified_primary", "verified_secondary"].includes(record.verification_status);
    if (!eligible) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Quiz question unavailable | Noor",
        description: "This quiz question is unavailable. Take the daily Islamic quiz on Noor.",
        canonical: `${origin}/quiz`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Quiz question unavailable</h1><p class="mt-4"><a class="underline" href="/quiz">Take the daily quiz</a></p></main>`,
      };
    }
    const canonicals = (await readAssetJson(env, request, "/data/quiz-canonicals.json")) || {};
    const canonicalId = (canonicals.map && canonicals.map[id]) || id;
    const canonical = `${origin}/quiz/${canonicalId}`;
    const questionBn = (record.question_bn || "").trim() || (record.question_en || "").trim() || "Islamic quiz question";
    const title = shortenMetaText(`${questionBn} | Noor Quiz`, 70);
    const description = shortenMetaText(
      (record.explanation_bn || "").trim() || (record.explanation_en || "").trim() || "Verified Islamic quiz question from Noor.",
      160
    );
    const options = Array.isArray(record.options_bn) ? record.options_bn : [];
    const answer = options[record.correct_answer] || "";
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      extraStructuredData: quizStructuredData(record, canonical),
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        ${breadcrumbMarkup([
          { label: "Home", href: "/" },
          { label: "Quiz", href: "/quiz" },
          { label: questionBn.slice(0, 60), href: `/quiz/${canonicalId}` },
        ])}
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        <p class="mt-4 text-lg text-muted-foreground">${esc(description)}</p>
        ${options.length ? `<ol class="mt-6 list-decimal pl-6">${options.map((o) => `<li class="py-1">${esc(o)}</li>`).join("")}</ol>` : ""}
        ${answer ? `<p class="mt-4 font-medium">Answer: ${esc(answer)}</p>` : ""}
        ${record.explanation_bn ? `<p class="mt-4 text-muted-foreground">${esc(record.explanation_bn)}</p>` : ""}
      </main>`,
    };
  }

  // ── Baby name detail (D1: always noindex; allowlist-gated) ────────
  const babyMatch = routePath.match(/^\/baby-names\/([^/]+)$/);
  if (babyMatch) {
    const slug = decodeURIComponent(babyMatch[1]);
    if (!isValidBabyNameSlugSegment(slug)) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Name not found | Noor",
        description: "This name could not be found. Browse Muslim baby names on Noor.",
        canonical: `${origin}/baby-names`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Name not found</h1><p class="mt-4"><a class="underline" href="/baby-names">Browse baby names</a></p></main>`,
      };
    }
    const allowlistDoc = (await readAssetJson(env, request, "/data/baby-name-sitemap-allowlist.json")) || {};
    // The allowlist file is a plain JSON array of slugs (verified against
    // the sitemap's getBabyNameAllowlist, which requires Array.isArray).
    const allowlist = Array.isArray(allowlistDoc) ? allowlistDoc : [];
    if (!allowlist.includes(slug)) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Name not found | Noor",
        description: "This name could not be found. Browse Muslim baby names on Noor.",
        canonical: `${origin}/baby-names`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Name not found</h1><p class="mt-4"><a class="underline" href="/baby-names">Browse baby names</a></p></main>`,
      };
    }
    // Paginated fetch (1000/page, max 3 pages) — same coverage as Vercel.
    // select("*") like the Vercel story fetch: a wrong column name would
    // 400 the whole query; the row shape is filtered in JS below.
    let rows = [];
    for (let page = 0; page < 3; page++) {
      const pageRows = await sbMany(env, "admin_content", {
        select: "*",
        "content_type": "in.(name,Name)",
        order: "id.asc",
        offset: String(page * 1000),
      }, 1000);
      rows = rows.concat(pageRows);
      if (pageRows.length < 1000) break;
    }
    const slugMap = assignBabyNameSlugs(rows.map((r) => ({ id: String(r.id), title: r.title })));
    const row = rows.find((r) => slugMap.get(String(r.id)) === slug);
    if (!row) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Name not found | Noor",
        description: "This name could not be found. Browse Muslim baby names on Noor.",
        canonical: `${origin}/baby-names`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Name not found</h1><p class="mt-4"><a class="underline" href="/baby-names">Browse baby names</a></p></main>`,
      };
    }
    const title = `${row.title} (${row.title_arabic || ""}) — Meaning in Bengali & English | Noor`;
    const description = shortenMetaText(
      [row.meaning_bn, row.meaning_en].filter(Boolean).join(" — ") || `Meaning of the name ${row.title}.`,
      160
    );
    const canonical = `${origin}/baby-names/${slug}`;
    const definedTerm = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "DefinedTerm",
      name: `${row.title}${row.title_arabic ? ` (${row.title_arabic})` : ""}`,
      description,
      inDefinedTermSet: "Muslim Baby Names",
    }).replace(/</g, "\\u003c")}</script>`;
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      robots: "noindex,nofollow",
      extraStructuredData: definedTerm,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        ${row.meaning_bn ? `<p class="mt-4 font-bangla text-lg">${esc(row.meaning_bn)}</p>` : ""}
        ${row.meaning_en ? `<p class="mt-4">${esc(row.meaning_en)}</p>` : ""}
        ${row.reference ? `<p class="mt-4 text-sm text-muted-foreground">Reference: ${esc(row.reference)}</p>` : ""}
      </main>`,
    };
  }

  // ── 99 Names detail (D1: always noindex; allowlist-gated) ──────────
  const namesMatch = routePath.match(/^\/99-names\/([^/]+)$/);
  if (namesMatch) {
    const slug = decodeURIComponent(namesMatch[1]);
    if (!isValidAllahNameSlugSegment(slug)) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Name not found | Noor",
        description: "This name of Allah could not be found. Browse the 99 Names of Allah on Noor.",
        canonical: `${origin}/99-names`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Name not found</h1><p class="mt-4"><a class="underline" href="/99-names">Browse the 99 Names</a></p></main>`,
      };
    }
    const allowlistDoc = (await readAssetJson(env, request, "/data/allah-name-sitemap-allowlist.json")) || {};
    // Plain JSON array of slugs (same shape as the baby-name allowlist).
    const allowlist = Array.isArray(allowlistDoc) ? allowlistDoc : [];
    if (!allowlist.includes(slug)) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Name not found | Noor",
        description: "This name of Allah could not be found. Browse the 99 Names of Allah on Noor.",
        canonical: `${origin}/99-names`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Name not found</h1><p class="mt-4"><a class="underline" href="/99-names">Browse the 99 Names</a></p></main>`,
      };
    }
    const names = (await readAssetJson(env, request, "/data/names-of-allah.json")) || [];
    const slugMap = assignAllahNameSlugs(names);
    const row = names.find((n) => slugMap.get(n.id) === slug);
    if (!row) {
      return {
        status: 404, robots: "noindex,nofollow",
        title: "Name not found | Noor",
        description: "This name of Allah could not be found. Browse the 99 Names of Allah on Noor.",
        canonical: `${origin}/99-names`,
        ogImage: ogDefault,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">Name not found</h1><p class="mt-4"><a class="underline" href="/99-names">Browse the 99 Names</a></p></main>`,
      };
    }
    const title = `${row.transliteration} (${row.arabic}) — Meaning in Bengali & English | Noor`;
    const description = shortenMetaText(
      [row.bengaliMeaning, row.meaning].filter(Boolean).join(" — ") || `Meaning of ${row.transliteration}.`,
      160
    );
    const canonical = `${origin}/99-names/${slug}`;
    const definedTerm = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "DefinedTerm",
      name: `${row.transliteration} (${row.arabic})`,
      description,
      inDefinedTermSet: "99 Names of Allah",
    }).replace(/</g, "\\u003c")}</script>`;
    return {
      status: 200, title, description, canonical, ogImage: ogDefault,
      robots: "noindex,nofollow",
      extraStructuredData: definedTerm,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">${esc(title)}</h1>
        ${row.bengaliMeaning ? `<p class="mt-4 font-bangla text-lg">${esc(row.bengaliMeaning)}</p>` : ""}
        ${row.meaning ? `<p class="mt-4">${esc(row.meaning)}</p>` : ""}
      </main>`,
    };
  }

  // ── /sitemap (HTML page, noindex) ───────────────────────────────────
  if (routePath === "/sitemap") {
    const surahs = (await readAssetJson(env, request, "/data/quran-surahs.json")) || [];
    const surahLinks = surahs.slice(0, 114).map((s) =>
      `<li><a class="underline" href="/quran/${s.number}">${esc(s.englishName || "")}</a></li>`).join("");
    return {
      status: 200,
      title: "Sitemap — Noor Islamic App",
      description: "Browse Noor's public Quran, Hadith, Dua, prayer, learning, support and policy pages.",
      canonical: `${origin}/sitemap`,
      ogImage: ogDefault,
      robots: "noindex,nofollow",
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">Sitemap</h1>
        <h2 class="mt-8 text-2xl font-bold">Main sections</h2>
        <ul class="mt-2 grid gap-2 sm:grid-cols-2">
          <li><a class="underline" href="/quran">Quran Reader</a></li>
          <li><a class="underline" href="/hadith">Hadith Collections</a></li>
          <li><a class="underline" href="/dua">Duas &amp; Supplications</a></li>
          <li><a class="underline" href="/stories">Islamic Stories</a></li>
          <li><a class="underline" href="/prayer-times">Prayer Times</a></li>
          <li><a class="underline" href="/qibla">Qibla Finder</a></li>
          <li><a class="underline" href="/quiz">Daily Islamic Quiz</a></li>
          <li><a class="underline" href="/tasbih">Digital Tasbih</a></li>
        </ul>
        <h2 class="mt-8 text-2xl font-bold">Quran surahs</h2>
        <ul class="mt-2 grid gap-2 sm:grid-cols-3">${surahLinks}</ul>
      </main>`,
    };
  }

  // ── /contact ───────────────────────────────────────────────────────
  if (routePath === "/contact") {
    return {
      status: 200,
      title: "Contact Us — যোগাযোগ | Noor",
      description: "Get in touch with the NOOR team — প্রশ্ন, পরামর্শ, বাগ রিপোর্ট বা সহযোগিতার জন্য আমাদের সাথে সরাসরি যোগাযোগ করুন।",
      canonical: `${origin}/contact`,
      ogImage: ogDefault,
      body: `<main class="mx-auto max-w-5xl px-4 py-10">
        <h1 class="text-4xl font-bold font-bangla-serif">Contact Us — যোগাযোগ</h1>
        <p class="mt-4 text-lg text-muted-foreground">Get in touch with the NOOR team — প্রশ্ন, পরামর্শ, বাগ রিপোর্ট বা সহযোগিতার জন্য আমাদের সাথে সরাসরি যোগাযোগ করুন।</p>
      </main>`,
    };
  }

  // ── /settings, /notifications: client-only meta, always noindex ────
  if (routePath === "/settings" || routePath === "/notifications") {
    return {
      status: 200,
      title: DEFAULT_TITLE,
      description: DEFAULT_DESC,
      canonical: `${origin}${routePath}`,
      ogImage: ogDefault,
      robots: "noindex,nofollow",
      body: "",
    };
  }

  return null;
}

// ─── Known SPA routes (Phase 5, M-05) ──────────────────────────────────
// Mirror of the client route table in src/App.tsx, used ONLY for the
// unknown-route 404 decision in onRequest: a path that matches no
// prerender branch AND no pattern here gets a genuine 404. A path that
// matches a pattern here passes through to the SPA shell untouched, so
// deep links and refresh keep working.
//
// Deliberate strictness notes:
// - /quran/:surahId(/:ayahId) is numeric-only here, matching the
//   prerender's own surah branch: /quran/abc is not a real surah route
//   and gets a 404 (the SPA has no numeric-free surah page).
// - /hadith/sahih-bukhari/:lang/:chapterId/:hadithNumber (three segments)
//   is the ONE App.tsx route the prerender does not cover; it must pass
//   through (its meta stays the generic shell meta — a Phase 4 gap, not
//   a 404).
// - /admin* and /demo/* are NOT listed here: they are passed through
//   earlier in onRequest (admin is authenticated and unindexed; demo
//   routes exist only in the local preview build behind
//   VITE_ENABLE_DEMO_ROUTES). Unknown /admin/* sub-paths therefore keep
//   today's soft-404 behaviour — a deliberate, documented exception.
// - /names is not listed: it redirects (CANONICAL_REDIRECTS) before
//   this check runs.
const KNOWN_SPA_ROUTE_PATTERNS = [
  /^\/$/,
  // Tier 1 static + hub + client-only routes (exact paths).
  /^\/(99-names|about|baby-names|calendar|contact|download|dua|hadith|islamic-app|prayer-guide|prayer-times|privacy-policy|qibla|quiz|sitemap|sources|stories|tasbih|terms|settings|notifications|quran)$/,
  // Quran detail (numeric only).
  /^\/quran\/\d+(?:\/\d+)?$/,
  // Hadith routes.
  /^\/hadith\/sahih-bukhari$/,
  /^\/hadith\/sahih-bukhari\/[^/]+$/,
  /^\/hadith\/sahih-bukhari\/[^/]+\/[^/]+$/,
  /^\/hadith\/sahih-bukhari\/[^/]+\/[^/]+\/[^/]+$/,
  /^\/hadith\/h\/[^/]+$/,
  /^\/hadith\/[^/]+$/,
  // Dua / stories / quiz / names detail routes.
  /^\/dua\/category\/[^/]+$/,
  /^\/dua\/[^/]+$/,
  /^\/stories\/category\/[^/]+$/,
  /^\/stories\/[^/]+(?:\/trailer)?$/,
  /^\/quiz\/[^/]+$/,
  /^\/baby-names\/[^/]+$/,
  /^\/99-names\/[^/]+$/,
];
const isKnownSpaRoute = (routePath) =>
  KNOWN_SPA_ROUTE_PATTERNS.some((pattern) => pattern.test(routePath));

// ─── Middleware entry point ────────────────────────────────────────────
export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const isPreviewPagesHost = url.hostname.endsWith(".noorapp-emv.pages.dev") && url.hostname !== "noorapp-emv.pages.dev";
  const isProjectPagesHost = url.hostname === "noorapp-emv.pages.dev";
  const withPreviewNoindex = (response) => {
    if (!isPreviewPagesHost && !isProjectPagesHost) return response;
    const headers = new Headers(response.headers);
    if (!/\bnoindex\b/i.test(headers.get("X-Robots-Tag") || "")) {
      headers.set("X-Robots-Tag", response.status >= 400 ? "noindex, nofollow" : "noindex");
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
  const nextWithPreviewNoindex = async () => withPreviewNoindex(await next());
  const routePath = url.pathname.replace(/\/+$/, "") || "/";

  // Canonicalize only the exact production www hostname. The destination is
  // fixed from shared configuration, never derived from an untrusted Host.
  // Keep API requests on their original host to avoid changing POST/CORS flows.
  if (url.hostname === WWW_HOST && routePath !== "/api" && !routePath.startsWith("/api/")) {
    const destination = new URL(request.url);
    destination.protocol = "https:";
    destination.hostname = SITE_HOST;
    destination.port = "";
    return new Response(null, {
      status: 308,
      headers: {
        Location: destination.toString(),
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  // Only GET is prerendered. Everything else (and every route the
  // middleware must not touch) passes through unchanged.
  if (request.method !== "GET") return nextWithPreviewNoindex();
  if (
    routePath.startsWith("/api/") ||
    routePath.startsWith("/admin") ||
    routePath === "/demo" ||
    routePath.startsWith("/demo/") ||
    routePath === "/sitemap.xml" ||
    routePath === "/sitemap-index.xml" ||
    routePath === "/robots.txt" ||
    /\.(png|jpe?g|gif|svg|webp|ico|css|js|mjs|json|txt|xml|webmanifest|map|mp3|wav|ogg|woff2?|ttf|otf|pdf)$/i.test(routePath)
  ) {
    return nextWithPreviewNoindex();
  }

  try {
    const origin = SITE_ORIGIN;
    const redirectOrigin = isPreviewPagesHost ? url.origin : SITE_ORIGIN;
    let meta = await resolveRoute(env, request, origin, routePath, redirectOrigin);
    if (!meta) meta = await resolveRouteRest(env, request, origin, routePath);
    // Unknown route (Phase 5, M-05): a path that is no prerender branch
    // and no known SPA route gets a genuine 404 with the app's own
    // "Page not found" copy (mirrors src/pages/NotFound.tsx) — never the
    // shell with 200, never a redirect to the homepage. A known SPA route
    // the prerender does not cover passes through to the shell untouched.
    if (!meta) {
      if (isKnownSpaRoute(routePath)) return nextWithPreviewNoindex();
      meta = {
        status: 404,
        robots: "noindex,nofollow",
        title: "Page Not Found | Noor",
        description: "This page could not be found. Browse Quran, Hadith, Dua, stories and prayer times on Noor.",
        canonical: `${origin}/`,
        ogImage: `${origin}/og-image.png`,
        body: `<main class="mx-auto max-w-5xl px-4 py-10"><h1 class="text-4xl font-bold">404</h1><p class="mt-4 text-xl text-muted-foreground">Oops! Page not found</p><p class="mt-4"><a class="underline" href="/">Return to Home</a></p></main>`,
      };
    }
    if (meta.redirect) return withPreviewNoindex(Response.redirect(meta.redirect, 301));

    // Load the SPA shell from the deployment and inject the meta.
    let shell = await readAssetText(env, request, "/app.html");
    if (!shell) shell = await readAssetText(env, request, "/index.html");
    if (!shell) return nextWithPreviewNoindex();

    const robots = isPreviewPagesHost && !(meta.robots && meta.robots.startsWith("noindex"))
      ? "noindex,follow"
      : meta.robots;
    let html = inject(shell, { ...meta, robots, origin });
    // AdSense script is stripped on 404/noindex responses (Vercel parity).
    if ((meta.status && meta.status >= 400) || (meta.robots && meta.robots.startsWith("noindex"))) {
      html = html.replace(/<script[^>]*adsbygoogle[^>]*>[\s\S]*?<\/script>/gi, "");
    }
    // Bot-body typography styles (Vercel parity, 200s only).
    if (!meta.status || meta.status === 200) {
      html = html.replace("</head>", `${CUSTOM_STYLES}</head>`);
    }
    return withPreviewNoindex(new Response(html, {
      status: meta.status || 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=300",
        "X-Noor-Prerender": "v101",
        "X-Noor-OG-Image": meta.storyOgImage || "default",
        // Phase 5 (M-05): machine-readable noindex on every error page,
        // alongside the <meta name="robots"> tag inject() adds.
        ...(meta.status && meta.status >= 400 ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      },
    }));
  } catch (error) {
    // Never break the site: any middleware failure falls through to the
    // plain SPA shell (the user still gets a working app; crawlers see
    // the generic shell, as they do today).
    return nextWithPreviewNoindex();
  }
}
