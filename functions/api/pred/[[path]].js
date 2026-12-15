/**
 * Prediction review feed — Cloudflare Pages Function.
 *
 * Route: /api/pred/*
 *   POST /api/pred/journal   dashboard syncs a compact snapshot of its call log
 *                            (anonymous clientId + series). Stored in KV VAULT.
 *   GET  /api/pred/model?series=KXBTC15M
 *                            reviewed calibration written by Claude Desktop
 *                            through the MCP tool submit_model_update.
 *
 * This endpoint never stores the Kalshi private key, account data or anything
 * personal — only prediction rows (confidence, direction, result, features).
 * Writes are anonymous so the public dashboard can sync without a secret; the
 * model write path is token-gated inside /mcp.
 */

const SERIES = new Set(['KXBTC15M', 'KXETH15M', 'KXSOL15M']);
const CLIENT_RE = /^[a-z0-9]{6,40}$/i;
const JOURNAL_PREFIX = 'pred:journal:';
const MODEL_PREFIX = 'pred:model:';
const MAX_BODY = 220 * 1024;
const MIN_WRITE_GAP_MS = 8000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function cleanWeights(w) {
  const src = w && typeof w === 'object' ? w : {};
  const out = {};
  for (const k of ['w0', 'w1', 'w2', 'w3', 'n']) {
    const n = numOrNull(src[k]);
    if (n != null) out[k] = n;
  }
  return out;
}

function cleanRow(r, series) {
  if (!r || typeof r !== 'object') return null;
  const t = numOrNull(r.t);
  if (t == null || t < 1600000000000) return null;
  const rowSeries = SERIES.has(r.s) ? r.s : (SERIES.has(r.series) ? r.series : series);
  const feats = r.feats && typeof r.feats === 'object' ? {
    imb: numOrNull(r.feats.imb),
    yesMom: numOrNull(r.feats.yesMom),
    refMom: numOrNull(r.feats.refMom),
  } : null;
  return {
    t: Math.round(t),
    s: rowSeries,
    start: numOrNull(r.start),
    pUp: numOrNull(r.pUp),
    vote: typeof r.vote === 'boolean' ? r.vote : null,
    dir: r.dir === 'spike' || r.dir === 'drop' ? r.dir : null,
    hit: typeof r.hit === 'boolean' ? r.hit : null,
    movePct: numOrNull(r.movePct),
    win: r.win ? String(r.win).slice(0, 60) : null,
    min: numOrNull(r.min),
    modelV: numOrNull(r.modelV) || 0,
    frozen: r.frozen === true,
    paper: r.paper && numOrNull(r.paper.pnl) != null ? { pnl: numOrNull(r.paper.pnl) } : null,
    feats,
  };
}

function cleanBuckets(b) {
  const src = b && typeof b === 'object' ? b : {};
  const out = {};
  for (const k of ['56-60', '61-65', '66-70', '71-75', '76-80', '81-85', '86-90', '91-100']) {
    const v = src[k];
    if (!v || typeof v !== 'object') continue;
    out[k] = {
      n: Math.max(0, Math.round(numOrNull(v.n) || 0)),
      hits: Math.max(0, Math.round(numOrNull(v.hits) || 0)),
      miss: Math.max(0, Math.round(numOrNull(v.miss) || 0)),
    };
  }
  return out;
}

function cleanWindows(w) {
  const src = w && typeof w === 'object' ? w : {};
  const out = {};
  for (const key of Object.keys(src).slice(-120)) {
    const v = src[key] && typeof src[key] === 'object' ? src[key] : null;
    if (!v) continue;
    const mins = {};
    for (const [m, mv] of Object.entries(v.mins || {})) {
      if (!/^\d{1,2}$/.test(m) || Number(m) > 14 || !mv || typeof mv !== 'object') continue;
      mins[m] = {
        n: Math.max(0, Math.round(numOrNull(mv.n) || 0)),
        hits: Math.max(0, Math.round(numOrNull(mv.hits) || 0)),
      };
    }
    const buckets = {};
    for (const k of ['56-60', '61-65', '66-70', '71-75', '76-80', '81-85', '86-90', '91-100']) {
      const bv = v.buckets && v.buckets[k];
      if (!bv || typeof bv !== 'object') continue;
      buckets[k] = {
        n: Math.max(0, Math.round(numOrNull(bv.n) || 0)),
        hits: Math.max(0, Math.round(numOrNull(bv.hits) || 0)),
      };
    }
    const models = {};
    for (const [mv, val] of Object.entries(v.models || {})) {
      if (!/^\d{1,13}$/.test(mv) || !val || typeof val !== 'object') continue;
      models[mv] = {
        n: Math.max(0, Math.round(numOrNull(val.n) || 0)),
        hits: Math.max(0, Math.round(numOrNull(val.hits) || 0)),
      };
    }
    out[String(key).slice(0, 60)] = {
      s: SERIES.has(v.s) ? v.s : null,
      n: Math.max(0, Math.round(numOrNull(v.n) || 0)),
      hits: Math.max(0, Math.round(numOrNull(v.hits) || 0)),
      miss: Math.max(0, Math.round(numOrNull(v.miss) || 0)),
      votes: {
        spike: Math.max(0, Math.round(numOrNull(v.votes && v.votes.spike) || 0)),
        drop: Math.max(0, Math.round(numOrNull(v.votes && v.votes.drop) || 0)),
      },
      mins,
      buckets,
      models,
      first: numOrNull(v.first) || 0,
      last: numOrNull(v.last) || 0,
    };
  }
  return out;
}

function cleanDaily(d) {
  const src = d && typeof d === 'object' ? d : {};
  const days = Object.keys(src)
    .filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k))
    .sort()
    .slice(-14);
  const out = {};
  for (const day of days) {
    const b = src[day] && typeof src[day] === 'object' ? src[day] : null;
    if (!b) continue;
    const series = {};
    if (b.series && typeof b.series === 'object') {
      for (const s of Object.keys(b.series)) {
        if (!SERIES.has(s)) continue;
        const v = b.series[s] || {};
        series[s] = {
          n: Math.max(0, Math.round(numOrNull(v.n) || 0)),
          hits: Math.max(0, Math.round(numOrNull(v.hits) || 0)),
          miss: Math.max(0, Math.round(numOrNull(v.miss) || 0)),
        };
      }
    }
    out[day] = {
      n: Math.max(0, Math.round(numOrNull(b.n) || 0)),
      hits: Math.max(0, Math.round(numOrNull(b.hits) || 0)),
      miss: Math.max(0, Math.round(numOrNull(b.miss) || 0)),
      paper: numOrNull(b.paper) || 0,
      buckets: cleanBuckets(b.buckets),
      series,
    };
  }
  return out;
}

function cleanHolds(h) {
  const src = h && typeof h === 'object' ? h : {};
  const rows = (Array.isArray(src.rows) ? src.rows : []).slice(0, 100).map(r => {
    const t = numOrNull(r && r.t);
    if (t == null || t < 1600000000000) return null;
    return {
      t,
      ticker: String(r.ticker || '').slice(0, 40),
      side: r.side === 'NO' ? 'NO' : 'YES',
      kind: r.kind === 'target' ? 'target' : 'wait',
      gap: numOrNull(r.gap),
      yes: numOrNull(r.yes),
      secsLeft: numOrNull(r.secsLeft),
      flipped: r.flipped === true,
    };
  }).filter(Boolean);
  return { rows, checks: numOrNull(src.checks) || 0, crossed: numOrNull(src.crossed) || 0 };
}

function seriesFrom(url) {
  const s = (url.searchParams.get('series') || 'KXBTC15M').trim();
  return SERIES.has(s) ? s : null;
}

export async function onRequest(context) {
  const { request, params, env } = context;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!env.VAULT) return json({ error: 'review feed not configured (bind KV namespace VAULT)' }, 503);

  const segs = (Array.isArray(params && params.path) ? params.path : [params && params.path])
    .filter(Boolean)
    .map(s => {
      try { return decodeURIComponent(String(s)); } catch (_) { return String(s); }
    });
  const action = segs[0] || '';

  try {
    if (action === 'journal' && method === 'POST') {
      const raw = await request.text();
      if (raw.length > MAX_BODY) return json({ error: 'snapshot too large', max: MAX_BODY }, 413);

      let body;
      try { body = JSON.parse(raw); } catch (_) { return json({ error: 'invalid json' }, 400); }
      if (!body || typeof body !== 'object') return json({ error: 'invalid body' }, 400);

      const clientId = String(body.clientId || '').trim();
      if (!CLIENT_RE.test(clientId)) return json({ error: 'invalid clientId' }, 400);
      const series = SERIES.has(body.series) ? body.series : null;
      if (!series) return json({ error: 'invalid series' }, 400);

      // One snapshot per browser, not per series: each dashboard snapshot carries
      // every series' rows and daily roll-up, so keying by series would duplicate
      // the same calls across keys and inflate the review totals.
      const key = `${JOURNAL_PREFIX}${clientId}`;
      const existing = await env.VAULT.get(key, { type: 'json' });
      const now = Date.now();
      if (existing && existing.updatedAt && now - existing.updatedAt < MIN_WRITE_GAP_MS) {
        return json({ ok: true, throttled: true, key });
      }

      const log = (Array.isArray(body.log) ? body.log : [])
        .slice(0, 400)
        .map(r => cleanRow(r, series))
        .filter(Boolean)
        .slice(0, 300);

      const snapshot = {
        clientId,
        series,
        appVersion: numOrNull(body.appVersion),
        weights: cleanWeights(body.weights),
        counts: body.counts && typeof body.counts === 'object' ? {
          total: numOrNull(body.counts.total),
          hits: numOrNull(body.counts.hits),
          miss: numOrNull(body.counts.miss),
          rate: numOrNull(body.counts.rate),
          paper: numOrNull(body.counts.paper),
        } : null,
        daily: cleanDaily(body.daily),
        windows: cleanWindows(body.windows),
        log,
        holds: cleanHolds(body.holds),
        updatedAt: now,
      };

      await env.VAULT.put(key, JSON.stringify(snapshot), {
        metadata: { updatedAt: now, series, rows: log.length },
        // Anonymous snapshots expire so abandoned browsers don't grow KV forever.
        expirationTtl: 60 * 86400,
      });
      return json({ ok: true, key, rows: log.length, updatedAt: now });
    }

    if (action === 'model' && method === 'GET') {
      const series = seriesFrom(url);
      if (!series) return json({ error: 'invalid series' }, 400);
      const stored = await env.VAULT.getWithMetadata(`${MODEL_PREFIX}${series}`, { type: 'text' });
      let model = null;
      if (stored.value) {
        try { model = JSON.parse(stored.value); } catch (_) { model = null; }
      }
      return json({
        series,
        model,
        updatedAt: stored.metadata && stored.metadata.updatedAt || null,
      });
    }

    return json({ error: 'not found', actions: ['POST /api/pred/journal', 'GET /api/pred/model?series='] }, 404);
  } catch (err) {
    return json({ error: 'review feed error', detail: String(err && err.message || err) }, 500);
  }
}
