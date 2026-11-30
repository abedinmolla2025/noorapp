// Cloudflare Pages Function: catch-all for unmatched /api/* paths (M-05).
//
// Pages Functions route before the _redirects SPA fallback, so without
// this file an unknown /api/* path (e.g. /api/test, or a Vercel-only
// endpoint such as /api/prerender that has no Pages equivalent) falls
// through to `/* /index.html 200` and returns the SPA shell as HTML.
// This catch-all returns a JSON 404 instead, so API clients never
// receive HTML for an endpoint that does not exist.
//
// Specific /api/* Functions win over this catch-all (Cloudflare routing:
// specific routes precede catch-alls), so /api/audio-proxy.js is
// unaffected. The only SPA caller of /api/* is the contact form's
// fire-and-forget POST to /api/send-contact-email (ContactForm.tsx),
// which never reads the response — it is unaffected; Phase 6 owns the
// real contact endpoint.
export async function onRequest(context) {
  const url = new URL(context.request.url);
  return new Response(JSON.stringify({ error: "Not found", path: url.pathname }), {
    status: 404,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
