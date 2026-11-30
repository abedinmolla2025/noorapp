// Cloudflare Pages Function: /sitemap.xml (issue M-02).
//
// Port of `api/sitemap.js` (Vercel serverless function) to the Workers
// runtime used by Cloudflare Pages Functions. Web-standard APIs only — no
// Node APIs, no `process.env`, no secrets.
//
// Why this exists: the sitemap generator lived only in the Vercel `api/`
// directory, so the Pages preview served the SPA shell as `/sitemap.xml`
// (HTTP 200, `application/xml`, body = homepage HTML). The Supabase edge
// function `sitemap` was probed first (30 Nov 2026): it is deployed but
// returns HTTP 500 "Error fetching sitemap data" with and without an auth
// key, so reuse is not viable — this port is the fix.
//
// Porting notes (behaviour preserved from the Vercel original):
// - Same route discovery: BASE_ROUTES + published duas (Supabase) + the
//   hardcoded story slugs + 114 surahs + 97 chapters x 3 languages +
//   verified quiz routes + verified hadith narration routes.
// - Same fail-safe semantics: any DB/file failure degrades to an empty
//   set for that family (never a partial set, never an error response).
// - Same gates: D1_DETAIL_NOINDEX=true excludes baby-name / 99-names
//   detail URLs; D3/D4 noindex slugs are excluded; quiz duplicate IDs
//   are excluded.
// - `fs` reads become `env.ASSETS` fetches of the deployed `/data/*.json`
//   files; `process.env` becomes `context.env`.
// - ORIGIN is the request origin (dynamic): the preview sitemap lists
//   preview-host URLs, production lists noorapp.in URLs (M-12).
// - The Supabase key is the public publishable key read from env
//   (SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY /
//   VITE_SUPABASE_ANON_KEY). It is public client config by design (it
//   ships in the JS bundle); it is never hardcoded here. If no key is
//   bound, DB-backed families degrade to empty, exactly as the Vercel
//   version degraded on a missing env var.

// ─── Slug helpers (inlined from src/lib/babyNameSlug.js and
// src/lib/allahNameSlug.js — canonical implementations; copied verbatim
// so this Function has zero imports. DO NOT change the algorithm: slugs
// are public, indexed URLs.) ──────────────────────────────────────────
function slugifyBabyName(title) {
  const lowered = String(title || "").trim().toLowerCase();
  const ascii = lowered.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  return ascii
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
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
    ordered.forEach((row, i) => {
      out.set(row.id, i === 0 ? base : `${base}-${i + 1}`);
    });
  }
  return out;
}
function isValidBabyNameSlugSegment(segment) {
  return typeof segment === "string" && /^[a-z0-9-]{1,80}$/.test(segment);
}
function slugifyAllahName(transliteration) {
  const lowered = String(transliteration || "").trim().toLowerCase();
  const ascii = lowered.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  return ascii
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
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
    ordered.forEach((row, i) => {
      out.set(row.id, i === 0 ? base : `${base}-${i + 1}`);
    });
  }
  return out;
}
function isValidAllahNameSlugSegment(segment) {
  return typeof segment === "string" && /^[a-z0-9-]{1,80}$/.test(segment);
}

// ─── Helpers ───────────────────────────────────────────────────────────
function logSitemapFailure(family, detail) {
  console.error(`[sitemap] ${family}: ${detail}`);
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Read a deployed static JSON file (dist/data/*, served at /data/*).
// Missing/malformed file => null (fail-safe, callers degrade).
async function readAssetJson(env, request, filename) {
  try {
    const res = await env.ASSETS.fetch(new Request(new URL(`/data/${filename}`, request.url)));
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function supabaseConfig(env) {
  const url = (
    env.SUPABASE_URL ||
    env.VITE_SUPABASE_URL ||
    "https://llicfiepatzgllmjhzbw.supabase.co"
  ).replace(/\/$/, "");
  const key =
    env.SUPABASE_ANON_KEY ||
    env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    env.VITE_SUPABASE_ANON_KEY ||
    "";
  return { url, key };
}

// Paginated Supabase REST read. Returns rows, or null on any failure
// (callers fail safe to an empty set — never a partial set).
async function sbPaginated(env, table, params) {
  const { url, key } = supabaseConfig(env);
  if (!key) return null;
  const rows = [];
  try {
    for (let offset = 0; ; offset += 1000) {
      const query = new URLSearchParams({ ...params, limit: "1000", offset: String(offset) });
      const response = await fetch(`${url}/rest/v1/${table}?${query}`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return null;
      const batch = await response.json();
      rows.push(...(batch || []));
      if (!batch || batch.length < 1000) break;
    }
    return rows;
  } catch {
    return null;
  }
}

// ─── Data families (same as the Vercel original) ───────────────────────
async function getAllahNameAllowlist(env, request) {
  const doc = await readAssetJson(env, request, "allah-name-sitemap-allowlist.json");
  if (!Array.isArray(doc)) {
    logSitemapFailure("allah-name-allowlist", "no readable allowlist file");
    return [];
  }
  return doc.filter((s) => isValidAllahNameSlugSegment(s));
}

async function getNoindexSlugs(env, request) {
  const doc = await readAssetJson(env, request, "noindex-slugs.json");
  if (!doc) {
    logSitemapFailure("noindex-slugs", "no readable noindex file");
    return { stories: new Set(), duas: new Set() };
  }
  return {
    stories: new Set(Array.isArray(doc.stories) ? doc.stories.filter((s) => typeof s === "string") : []),
    duas: new Set(Array.isArray(doc.duas) ? doc.duas.filter((s) => typeof s === "string") : []),
  };
}

async function getVerifiedHadithRoutes(env) {
  const rows = await sbPaginated(env, "hadiths", {
    select: "id,slug",
    book_key: "eq.bukhari",
    order: "hadith_number.asc",
  });
  if (rows === null) {
    logSitemapFailure("hadith-routes", "fetch failed");
    return [];
  }
  const seen = new Set();
  const routes = [];
  for (const row of rows) {
    const slug = typeof row?.slug === "string" ? row.slug.trim() : "";
    if (!slug || !/^[a-z0-9-]+$/.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    routes.push(`/hadith/h/${slug}`);
  }
  return routes;
}

async function getAllahNamesData(env, request) {
  const doc = await readAssetJson(env, request, "names-of-allah.json");
  if (!Array.isArray(doc)) {
    logSitemapFailure("allah-names-data", "no readable names data file");
    return [];
  }
  return doc;
}

async function getVerifiedAllahNameRoutes(env, request) {
  const allowlist = await getAllahNameAllowlist(env, request);
  const names = await getAllahNamesData(env, request);
  if (allowlist.length === 0 || names.length === 0) {
    logSitemapFailure("allah-name-routes", "allowlist or names data empty");
    return [];
  }
  const slugMap = assignAllahNameSlugs(names.map((n) => ({ id: n.id, transliteration: n.transliteration })));
  const seen = new Set();
  const routes = [];
  for (const n of names) {
    const slug = slugMap.get(n.id);
    if (slug && allowlist.includes(slug) && !seen.has(slug)) {
      seen.add(slug);
      routes.push(`/99-names/${encodeURIComponent(slug)}`);
    }
  }
  return routes.filter((r) => allowlist.includes(decodeURIComponent(r.split("/")[2])));
}

async function getBabyNameAllowlist(env, request) {
  const doc = await readAssetJson(env, request, "baby-name-sitemap-allowlist.json");
  if (!Array.isArray(doc)) {
    logSitemapFailure("baby-name-allowlist", "no readable allowlist file");
    return [];
  }
  return doc.filter((s) => isValidBabyNameSlugSegment(s));
}

async function getVerifiedNameRoutes(env, request) {
  const allowlist = await getBabyNameAllowlist(env, request);
  if (allowlist.length === 0) {
    logSitemapFailure("baby-name-routes", "missing env or empty allowlist");
    return [];
  }
  const rows = await sbPaginated(env, "admin_content", {
    select: "id,title",
    content_type: "eq.name",
    is_published: "eq.true",
    order: "created_at.asc",
  });
  if (rows === null) {
    logSitemapFailure("baby-name-routes", "fetch failed");
    return [];
  }
  const slugMap = assignBabyNameSlugs((rows || []).map((r) => ({ id: String(r.id), title: r.title })));
  const seen = new Set();
  const routes = [];
  for (const row of rows || []) {
    const slug = slugMap.get(String(row.id));
    if (slug && allowlist.includes(slug) && !seen.has(slug)) {
      seen.add(slug);
      routes.push(`/baby-names/${encodeURIComponent(slug)}`);
    }
  }
  return routes.filter((r) => allowlist.includes(decodeURIComponent(r.split("/")[2])));
}

async function getQuizDuplicateIds(env, request) {
  const doc = await readAssetJson(env, request, "quiz-canonicals.json");
  if (doc && typeof doc.map === "object" && !Array.isArray(doc.map)) {
    return new Set(Object.keys(doc.map));
  }
  logSitemapFailure("quiz-duplicates", "canonicals file missing or unparseable; excluding nothing");
  return new Set();
}

async function getVerifiedQuizRoutes(env, request) {
  const rows = await sbPaginated(env, "quiz_questions", {
    select: "id",
    is_active: "eq.true",
    verification_status: "in.(verified,verified_primary,verified_secondary)",
    order: "created_at.asc",
  });
  if (rows === null) {
    logSitemapFailure("quiz-routes", "fetch failed");
    return [];
  }
  const duplicateIds = await getQuizDuplicateIds(env, request);
  return rows
    .filter((row) => row.id && !duplicateIds.has(row.id))
    .map((row) => `/quiz/${encodeURIComponent(row.id)}`);
}

async function getPublishedDuaRoutes(env) {
  const rows = await sbPaginated(env, "admin_content", {
    select: "slug",
    content_type: "in.(dua,Dua)",
    is_published: "eq.true",
    status: "eq.published",
    slug: "not.is.null",
    order: "created_at.asc",
  });
  if (rows === null) {
    logSitemapFailure("dua-routes", "fetch failed");
    return [];
  }
  const uuidOnly = /^[0-9a-f]{8}-[0-9a-f-]{27,36}$/iu;
  const validSlug = (value) => {
    const slug = typeof value === "string" ? value.trim() : "";
    return slug && !uuidOnly.test(slug) && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_-]*$/u.test(slug) ? slug : null;
  };
  return rows.flatMap((row) => {
    const slug = validSlug(row?.slug);
    return slug ? [`/dua/${encodeURIComponent(slug)}`] : [];
  });
}

const BASE_ROUTES = [
  "/", "/quran", "/hadith", "/hadith/sahih-bukhari",
  "/hadith/sahih-bukhari/bangla", "/hadith/sahih-bukhari/english", "/hadith/sahih-bukhari/urdu",
  "/dua", "/prayer-times", "/prayer-guide", "/qibla", "/tasbih", "/99-names", "/baby-names",
  "/calendar", "/quiz", "/stories", "/about", "/contact", "/sources",
  "/privacy-policy", "/terms", "/download", "/islamic-app",
];

// D1 (2026-10-19, owner-approved limited scope): Baby Names + 99 Names detail
// pages are noindex until enriched, so their detail URLs are excluded from the
// sitemap (a sitemap must not list noindexed URLs — conflicting signals).
// Hub pages (/baby-names, /99-names in BASE_ROUTES above) stay indexed.
// Reversal: set D1_DETAIL_NOINDEX back to false.
const D1_DETAIL_NOINDEX = true;

// All story slugs extracted from the database/assets (same list as the
// Vercel original — the sitemap's story coverage is hardcoded there).
const STORY_SLUGS = [
  "abdullah-ibn-abbas-knowledge-islam", "abu-bakr-siddiq-companion-cave-islam",
  "abu-hurairah-father-of-kittens",
  "abu-ubaidah-ibn-al-islam", "ali-ibn-abi-talib-bravery-islam",
  "ashura-muharram-musa-victory", "battle-badr-preparation-supplication-islam",
  "bilal-ibn-rabah-ra-islam", "bilal-ibn-rabah-steadfast-islam",
  "devotion-trial-jurayj-lesson-islam", "eid-ul-adha-sacrifice-ibrahim",
  "eid-ul-fitr-reward-ramadan", "farewell-pilgrimage-perfection-faith-islam",
  "first-envoy-mus-ab-islam", "ghadir-khumm-declaration-leadership",
  "grand-opening-conquest-makkah-islam", "hijri-new-year-spirit-migration",
  "isra-miraj-night-journey", "khadija-bint-khuwaylid-support-islam",
  "lailatul-qadr-night-of-power", "laylat-al-miraj-divine-journey",
  "legacy-servant-anas-ibn-islam", "manifest-victory-patience-divine-islam",
  "mawlid-al-nabi-birth-mercy", "people-ditch-steadfast-faith-islam",
  "people-of-cave-story-islam", "prophet-adam-story-islam",
  "prophet-ayyub-story-islam", "prophet-dawud-story-islam",
  "prophet-hud-story-islam", "prophet-ibrahim-fire-story-islam",
  "prophet-ibrahim-story-islam", "prophet-isa-birth-story",
  "prophet-isa-miraculous-birth", "prophet-isa-story-islam",
  "prophet-lut-story", "prophet-lut-story-islam",
  "prophet-muhammad-conquest-makkah-mercy",
  "prophet-muhammad-crying-palm-tree",
  "prophet-muhammad-farewell-sermon", "prophet-muhammad-first-revelation",
  "prophet-muhammad-journey-taif",
  "prophet-muhammad-miracle-food-trench",
  "prophet-muhammad-night-hijrah-ali",
  "prophet-muhammad-spider-web-hijrah", "prophet-muhammad-splitting-moon",
  "prophet-muhammad-treaty-hudaybiyyah", "prophet-musa-khidr-story-islam",
  "prophet-musa-pharaoh-story", "prophet-musa-story-islam",
  "prophet-nuh-ark-story-islam", "prophet-nuh-story-islam",
  "prophet-salih-story-islam", "prophet-shuayb-story-islam",
  "prophet-sulayman-ant-story-islam", "prophet-sulayman-story-islam",
  "prophet-yunus-story-islam", "prophet-yunus-whale-story",
  "prophet-yunus-whale-story-detailed", "prophet-yusuf-full-story",
  "prophet-yusuf-story-islam", "prophet-zakariyya-story-islam",
  "radiance-innocence-incident-ifk-islam", "sacrifice-youth-ali-ibn-islam",
  "salman-farsi-story-islam", "scholar-ummah-life-adab-islam",
  "second-two-abu-bakr-islam", "shab-e-barat-night-of-forgiveness",
  "transformation-direction-divine-sovereignty-islam",
  "triumph-truth-repentance-ka-islam", "umar-accepting-islam-story",
  "umar-ibn-khattab-story-islam",
  "well-rumah-eternal-charity-islam", "yawm-al-arafah-day-of-forgiveness"
];

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const ORIGIN = new URL(request.url).origin;

  const routes = [...BASE_ROUTES];

  const noindexSlugs = await getNoindexSlugs(env, request);
  routes.push(...(await getPublishedDuaRoutes(env)).filter((r) => !noindexSlugs.duas.has(decodeURIComponent(r.slice(5)))));

  STORY_SLUGS.forEach((slug) => {
    if (!noindexSlugs.stories.has(slug)) routes.push(`/stories/${slug}`);
  });

  for (let i = 1; i <= 114; i++) routes.push(`/quran/${i}`);

  for (const lang of ["bangla", "english", "urdu"]) {
    for (let i = 1; i <= 97; i++) routes.push(`/hadith/sahih-bukhari/${lang}/chapter-${i}`);
  }

  routes.push(...await getVerifiedQuizRoutes(env, request));

  if (!D1_DETAIL_NOINDEX) {
    routes.push(...await getVerifiedNameRoutes(env, request));
  }

  if (!D1_DETAIL_NOINDEX) {
    routes.push(...await getVerifiedAllahNameRoutes(env, request));
  }

  routes.push(...await getVerifiedHadithRoutes(env));

  const seenLocs = new Set();
  const uniqueRoutes = routes.filter((route) => {
    const loc = `${ORIGIN}${route}`;
    if (seenLocs.has(loc)) return false;
    seenLocs.add(loc);
    return true;
  });
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${uniqueRoutes.map((route) => `  <url><loc>${xmlEscape(`${ORIGIN}${route}`)}</loc><changefreq>weekly</changefreq><priority>${route === "/" ? "1.0" : "0.8"}</priority></url>`).join("\n")}\n</urlset>`;
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=300",
    },
  });
}
