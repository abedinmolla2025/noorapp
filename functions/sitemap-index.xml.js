// Cloudflare Pages Function: /sitemap-index.xml (issue M-02).
//
// Port of `api/sitemap-index.js` (Vercel). Returns a real <sitemapindex>
// listing the site's single sitemap. No DB access, no secrets.
// The canonical origin is fixed to the production apex host for every
// request; preview responses remain noindexed by middleware.
import { SITE_ORIGIN } from "../src/lib/site-origin.ts";
export async function onRequest(context) {
  const { request } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const ORIGIN = SITE_ORIGIN;
  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `  <sitemap><loc>${ORIGIN}/sitemap.xml</loc></sitemap>\n` +
    `</sitemapindex>`;
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=300",
    },
  });
}
