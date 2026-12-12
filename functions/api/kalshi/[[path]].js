/**
 * Kalshi API relay — Cloudflare Pages Function.
 *
 * Route: /api/kalshi/*  (file path functions/api/kalshi/[[path]].js)
 *
 * The browser cannot call Kalshi's API directly: requests that carry an Origin
 * header are rejected (403 / no Access-Control-Allow-Origin), so a static page
 * always ends up with "Failed to fetch". This function forwards the request to
 * Kalshi from the edge, where CORS does not apply.
 *
 * Public market-data reads need no auth. Live orders arrive already signed by
 * the browser (WebCrypto, private key never leaves the device); the relay just
 * passes the KALSHI-ACCESS-* headers through untouched. It never sees your key.
 */

const UPSTREAMS = [
  'https://api.elections.kalshi.com/trade-api/v2',
  'https://external-api.kalshi.com/trade-api/v2',
];

const AUTH_HEADERS = [
  'KALSHI-ACCESS-KEY',
  'KALSHI-ACCESS-SIGNATURE',
  'KALSHI-ACCESS-TIMESTAMP',
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Accept,Content-Type,' + AUTH_HEADERS.join(','),
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

export async function onRequest(context) {
  const { request, params } = context;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(method)) {
    return json({ error: 'method not allowed' }, 405);
  }

  const segments = Array.isArray(params.path)
    ? params.path
    : params.path
      ? [params.path]
      : [];
  const search = new URL(request.url).search || '';
  const suffix = '/' + segments.map(encodeURIComponent).join('/') + search;

  const authKey = request.headers.get('KALSHI-ACCESS-KEY');
  const body = (method === 'POST' || method === 'DELETE') ? await request.text() : undefined;

  let lastMiss = null; // keep the last non-ok upstream response (usually a 404)

  for (const base of UPSTREAMS) {
    try {
      const headers = { Accept: 'application/json' };
      if (body) headers['Content-Type'] = 'application/json';
      if (authKey) {
        for (const h of AUTH_HEADERS) {
          const v = request.headers.get(h);
          if (v) headers[h] = v;
        }
      }

      const upstream = await fetch(base + suffix, { method, headers, body });
      const text = await upstream.text();

      // Authenticated calls: return Kalshi's own answer (including 4xx errors)
      // immediately. Retrying a POST could double-place an order.
      if (authKey || upstream.ok) {
        return new Response(text, {
          status: upstream.status,
          headers: {
            ...CORS,
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        });
      }
      // Public read failed on this mirror. Keep the 4xx (e.g. unknown ticker)
      // so callers see Kalshi's real status instead of a misleading 502, then
      // try the next mirror.
      if (upstream.status >= 400 && upstream.status < 500) {
        lastMiss = { status: upstream.status, text };
      }
    } catch (_) {
      // network error — try the next upstream
    }
  }

  if (lastMiss) {
    return new Response(lastMiss.text, {
      status: lastMiss.status,
      headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  return json({ error: 'kalshi upstream unavailable', path: suffix }, 502);
}
