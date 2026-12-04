// Cloudflare Worker: Free tier 5 downloads / 24 hours (survives extension reinstall)
// Dashboard: Workers & Pages → Create → paste this file. No KV bind required.
//
// After deploy, copy the workers.dev URL into FREE_RATE_LIMIT_API in license.js
//
// Note: caches.default is per data centre, so a user who changes network location
// can get a fresh slot list. Treat this Worker as a speed bump, not as enforcement.
// If the Free limit must hold for real, store the timestamps in KV or D1 instead.

const FREE_DOWNLOAD_LIMIT = 5;
const WINDOW_MS = 24 * 60 * 60 * 1000;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() }
  });
}

async function clientId(request) {
  const ip = (
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0] ||
    '0'
  ).trim();
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode('fvd-free-v1|' + ip)
  );
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method !== 'POST') {
      return json({ error: 'method_not_allowed' }, 405);
    }

    const id = await clientId(request);
    const cache = caches.default;
    const cacheKey = new Request(new URL('/slots/' + id, request.url).toString(), { method: 'GET' });
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    const hit = await cache.match(cacheKey);

    let stamps = [];
    if (hit) {
      try {
        const parsed = JSON.parse(await hit.text());
        if (Array.isArray(parsed)) {
          stamps = parsed.filter((ts) => Number.isFinite(ts) && ts > cutoff);
        }
      } catch (e) {
        stamps = [];
      }
    }

    if (stamps.length >= FREE_DOWNLOAD_LIMIT) {
      const nextAllowedAt = Math.min(...stamps) + WINDOW_MS;
      const minutesRemaining = Math.max(1, Math.ceil((nextAllowedAt - now) / 60000));
      return json({ allowed: false, minutesRemaining, remaining: 0 });
    }

    stamps.push(now);
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(stamps), {
        headers: {
          'Cache-Control': 'public, max-age=86400',
          'Content-Type': 'application/json'
        }
      })
    );
    return json({
      allowed: true,
      minutesRemaining: 0,
      remaining: FREE_DOWNLOAD_LIMIT - stamps.length
    });
  }
};
