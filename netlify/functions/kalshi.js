/**
 * Kalshi API relay (Netlify Function).
 *
 * The browser cannot call Kalshi's public API directly: requests that carry an
 * Origin header are rejected (403 / no Access-Control-Allow-Origin), so a
 * static page always ends up with "Failed to fetch".
 *
 * This function forwards /api/kalshi/* to Kalshi's public trade API from the
 * server, where CORS does not apply. No API key is needed for market data.
 */

const UPSTREAMS = [
  'https://api.elections.kalshi.com/trade-api/v2',
  'https://external-api.kalshi.com/trade-api/v2'
];

const PREFIXES = ['/api/kalshi', '/.netlify/functions/kalshi'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Accept,Content-Type'
};

function subPath(path) {
  let p = path || '/';
  for (const prefix of PREFIXES) {
    if (p === prefix || p.startsWith(prefix + '/')) {
      p = p.slice(prefix.length);
      break;
    }
  }
  if (!p.startsWith('/')) p = '/' + p;
  return p;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS, body: '' };
  }

  const path = subPath(event.path);
  const query = event.rawQuery ? '?' + event.rawQuery : '';
  const url = path + query;

  for (const base of UPSTREAMS) {
    try {
      const res = await fetch(base + url, {
        headers: { Accept: 'application/json' }
      });
      const body = await res.text();
      if (!res.ok) continue;
      return {
        statusCode: res.status,
        headers: {
          ...CORS,
          'Content-Type': res.headers.get('content-type') || 'application/json',
          'Cache-Control': 'public, max-age=2'
        },
        body
      };
    } catch (e) {
      // try the next upstream
    }
  }

  return {
    statusCode: 502,
    headers: { ...CORS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: 'kalshi upstream unavailable', path: url })
  };
};
