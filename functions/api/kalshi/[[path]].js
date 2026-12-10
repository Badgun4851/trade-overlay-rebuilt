/**
 * Kalshi API relay — Cloudflare Pages Function.
 *
 * Route: /api/kalshi/*  (file path functions/api/kalshi/[[path]].js)
 *
 * The browser cannot call Kalshi's public API directly: requests that carry an
 * Origin header are rejected (403 / no Access-Control-Allow-Origin), so a
 * static page always ends up with "Failed to fetch". This function forwards
 * the request to Kalshi from the edge, where CORS does not apply. No API key
 * is needed for market-data reads.
 */

const UPSTREAMS = [
  'https://api.elections.kalshi.com/trade-api/v2',
  'https://external-api.kalshi.com/trade-api/v2',
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Accept,Content-Type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

export async function onRequest(context) {
  const { request, params } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'method not allowed' }, 405);
  }

  const segments = Array.isArray(params.path)
    ? params.path
    : params.path
      ? [params.path]
      : [];
  const search = new URL(request.url).search || '';
  const suffix = '/' + segments.map(encodeURIComponent).join('/') + search;

  for (const base of UPSTREAMS) {
    try {
      const upstream = await fetch(base + suffix, {
        headers: { Accept: 'application/json' },
      });
      const body = await upstream.text();
      if (!upstream.ok) continue;
      return new Response(body, {
        status: 200,
        headers: {
          ...CORS,
          'Content-Type': 'application/json',
          // Live data: never cache in the browser or at the edge
          'Cache-Control': 'no-store',
        },
      });
    } catch (_) {
      // try the next upstream
    }
  }

  return json({ error: 'kalshi upstream unavailable', path: suffix }, 502);
}
