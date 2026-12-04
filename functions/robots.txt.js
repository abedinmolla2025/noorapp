// Cloudflare Pages Function: /robots.txt (issue M-12).
//
// The static public/robots.txt and this Pages Function share the canonical
// apex sitemap URL; preview deployments are marked noindex separately.
// Body otherwise identical to public/robots.txt.
import { SITE_ORIGIN } from "../src/lib/site-origin.ts";
const POLICY_LINES = [
  "User-agent: Googlebot",
  "Allow: /",
  "Disallow: /admin/",
  "Disallow: /api/",
  "Allow: /api/audio-proxy",
  "",
  "User-agent: Bingbot",
  "Allow: /",
  "",
  "User-agent: Twitterbot",
  "Allow: /",
  "",
  "User-agent: facebookexternalhit",
  "Allow: /",
  "",
  "User-agent: *",
  "Allow: /",
  "Disallow: /admin/",
  "Disallow: /api/",
  "",
  "",
];

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const body = `${POLICY_LINES.join("\n")}Sitemap: ${SITE_ORIGIN}/sitemap.xml\n`;
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
