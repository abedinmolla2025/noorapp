// Cloudflare Pages Function: /robots.txt (issue M-12).
//
// The static public/robots.txt hardcodes `Sitemap: https://noorapp.in/sitemap.xml`.
// That is correct on production but wrong on a preview host, where it points
// at a sitemap URL that does not serve a sitemap yet. This Function shadows
// the static file (Functions route before static assets) and emits the same
// policy with the Sitemap line built from the request origin, so the line
// always resolves to a sitemap that actually serves on the serving host.
// Body otherwise identical to public/robots.txt.
const POLICY_LINES = [
  "User-agent: Googlebot",
  "Allow: /",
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
];

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const ORIGIN = new URL(request.url).origin;
  const body = `${POLICY_LINES.join("\n")}Sitemap: ${ORIGIN}/sitemap.xml\n`;
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
