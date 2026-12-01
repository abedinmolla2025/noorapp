// Cloudflare Pages Function: audio proxy (issue M-01).
//
// Port of `api/audio-proxy.js` (Vercel serverless function) to the Workers
// runtime used by Cloudflare Pages Functions. Web-standard APIs only — no
// Node APIs, no `process.env`, no secrets.
//
// Why this exists: the story player (`src/pages/StoryDetailPage.tsx`) always
// fetches audio through `/api/audio-proxy?url=...`. On Pages there was no
// function to serve that route, so the SPA fallback (`/* /index.html 200`)
// answered every audio request with the homepage HTML and playback failed
// on every story. This Function restores the route.
//
// Security model (unchanged from the Vercel version):
// - Allow-list ONLY `audio.noorapp.in` and `files.manuscdn.com`, exact host
//   match, https only. Anything else is refused — this is not a general
//   proxy, and there is no SSRF path to arbitrary hosts.
// - Redirects are followed manually (max 5), re-validating protocol +
//   allow-list on every hop, so an allow-listed host cannot bounce the
//   request to an arbitrary host.
// - `drive.usercontent.google.com` is deliberately NOT allow-listed (the 3
//   Drive-hosted story files stay blocked by design — see M-14; they need a
//   re-host decision, not a proxy workaround).
//
// Deliberate deviations from the Vercel version (both documented here):
// 1. A redirect to a disallowed host returns 403 here (the Vercel version
//    returned 502). The migration spec requires 403 for a disallowed
//    redirect target; nothing is leaked by it, since the attacker already
//    knows the initial URL and the redirect target is chosen by the
//    allow-listed upstream, not by the requester.
// 2. `Cache-Control: public, max-age=31536000, immutable` is set only on
//    200/206 responses. The Vercel version set it unconditionally, which
//    would cache an upstream 404 for a year. Error responses get
//    `no-store` instead.
// 3. URLs carrying embedded credentials (`https://user:pass@host/...`) are
//    rejected with 400. Audio URLs never need basic auth; forwarding
//    credentials to an upstream is never acceptable.

const ALLOWED_AUDIO_HOSTS = new Set([
  "audio.noorapp.in",
  "files.manuscdn.com",
]);

const MAX_REDIRECTS = 5;

function isAllowedAudioUrl(url) {
  return url.protocol === "https:" && ALLOWED_AUDIO_HOSTS.has(url.hostname);
}

function errorResponse(body, status, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export async function onRequest(context) {
  const { request } = context;
  const method = request.method;

  // CORS preflight.
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, Content-Type",
      },
    });
  }

  if (method !== "GET" && method !== "HEAD") {
    return errorResponse("Method Not Allowed", 405, {
      Allow: "GET, HEAD, OPTIONS",
    });
  }

  // `URLSearchParams.get` returns the first value, matching the Vercel
  // version's single-value behaviour for a repeated `url` parameter.
  const rawUrl = new URL(request.url).searchParams.get("url");

  let target;
  try {
    target = new URL(rawUrl || "");
  } catch {
    return errorResponse("Invalid audio URL", 400);
  }

  // Non-http(s) schemes (ftp:, data:, javascript:, ...) are invalid input.
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return errorResponse("Invalid audio URL", 400);
  }

  // https only, exact allow-listed host. (http: is refused, not upgraded —
  // same as the Vercel version.)
  if (!isAllowedAudioUrl(target)) {
    return errorResponse("Audio host is not allowed", 403);
  }

  // Never forward embedded credentials to an upstream.
  if (target.username || target.password) {
    return errorResponse("Invalid audio URL", 400);
  }

  const headers = new Headers();
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);

  try {
    let upstream;
    let current = target;
    for (let hop = 0; ; hop++) {
      const response = await fetch(current, {
        method,
        headers,
        redirect: "manual",
      });
      const location = response.headers.get("location");
      const isRedirect =
        response.status >= 300 && response.status < 400 && location;
      if (!isRedirect) {
        upstream = response;
        break;
      }
      if (hop >= MAX_REDIRECTS) {
        return errorResponse("Unable to fetch audio", 502);
      }
      let next;
      try {
        next = new URL(location, current);
      } catch {
        return errorResponse("Unable to fetch audio", 502);
      }
      if (!isAllowedAudioUrl(next)) {
        // Cross-host (or protocol-downgrade) redirect: refuse to proxy it.
        return errorResponse("Audio host is not allowed", 403);
      }
      current = next;
    }

    // Pass the upstream status through (200/206 on success; e.g. an
    // upstream 404 stays a 404 so the player sees a real failure, not a
    // proxy error). Stream the body directly — no buffering.
    const responseHeaders = new Headers();
    responseHeaders.set("Access-Control-Allow-Origin", "*");
    responseHeaders.set(
      "Accept-Ranges",
      upstream.headers.get("accept-ranges") || "bytes",
    );
    if (upstream.status === 200 || upstream.status === 206) {
      responseHeaders.set(
        "Cache-Control",
        "public, max-age=31536000, immutable",
      );
    } else {
      responseHeaders.set("Cache-Control", "no-store");
    }
    for (const name of [
      "content-type",
      "content-length",
      "content-range",
      "etag",
      "last-modified",
    ]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }

    // HEAD responses must carry headers only, never a body.
    return new Response(method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch {
    return errorResponse("Unable to fetch audio", 502);
  }
}
