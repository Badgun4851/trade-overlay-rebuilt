/**
 * Kalshi scalp MCP server — Cloudflare Pages Function.
 *
 * Route: POST /mcp   (file path functions/mcp.js)
 * Transport: MCP Streamable HTTP, JSON-RPC 2.0, stateless (JSON responses).
 *
 * Auth (required):
 *   Authorization: Bearer <MCP_TOKEN>     (falls back to VAULT_TOKEN)
 *   or X-MCP-Token: <token>
 *   or ?token=<token> on the URL (for clients that cannot send headers)
 *
 * Tools (no order placement, no private key ever involved):
 *   list_markets, get_orderbook, get_window, get_prediction,
 *   get_reference_price, get_dip_signal, vault_list, vault_get, get_knowledge,
 *   get_prediction_review, submit_model_update
 *
 * get_prediction_review + submit_model_update are the daily review loop: the
 * dashboard syncs its right/wrong call log to KV, Claude reads it here and can
 * write reviewed calibration weights back (no orders, only model numbers).
 */

const KALSHI_BASES = [
  'https://api.elections.kalshi.com/trade-api/v2',
  'https://external-api.kalshi.com/trade-api/v2',
];

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'kalshi-scalp-mcp', version: '1.1.0' };
const KEY_PREFIX = 'v1:';
const REVIEW_PREFIX = 'pred:journal:';
const MODEL_PREFIX = 'pred:model:';
const SERIES = ['KXBTC15M', 'KXETH15M', 'KXSOL15M'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST,GET,HEAD,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-MCP-Token,Mcp-Session-Id,Accept',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
};

const TOOLS = [
  {
    name: 'list_markets',
    description: 'List open Kalshi 15-minute markets for a series, soonest close first.',
    inputSchema: {
      type: 'object',
      properties: {
        series: { type: 'string', description: 'Series ticker, e.g. KXBTC15M, KXETH15M, KXSOL15M', default: 'KXBTC15M' },
        limit: { type: 'number', description: 'Max markets (1-50)', default: 10 },
      },
    },
  },
  {
    name: 'get_orderbook',
    description: 'YES/NO ladder for a market: best bid/ask, mid, spread, top levels, imbalance.',
    inputSchema: {
      type: 'object',
      properties: { ticker: { type: 'string', description: 'Kalshi market ticker' } },
      required: ['ticker'],
    },
  },
  {
    name: 'get_window',
    description: 'Current 15m window: target, minutes in/left, YES/NO %, dip zone flags, orderbook.',
    inputSchema: {
      type: 'object',
      properties: { series: { type: 'string', default: 'KXBTC15M' } },
    },
  },
  {
    name: 'get_prediction',
    description: 'Order-flow prediction from top-5 depth imbalance. 55% and below are not actionable.',
    inputSchema: {
      type: 'object',
      properties: { series: { type: 'string', default: 'KXBTC15M' } },
    },
  },
  {
    name: 'get_reference_price',
    description: 'BTC/ETH/SOL composite spot (Coinbase + Kraken + Bitstamp) and Kraken 60s average.',
    inputSchema: {
      type: 'object',
      properties: { asset: { type: 'string', enum: ['BTC', 'ETH', 'SOL'], default: 'BTC' } },
    },
  },
  {
    name: 'get_dip_signal',
    description: 'Evaluates the scalp/dip rules against the current window (dip zone, high-risk watch, late-window lockout).',
    inputSchema: {
      type: 'object',
      properties: { series: { type: 'string', default: 'KXBTC15M' } },
    },
  },
  {
    name: 'vault_list',
    description: 'List private vault keys (knowledge files and notes).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vault_get',
    description: 'Read one private vault value by key, e.g. knowledge/prediction-playbook.md.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Vault key' } },
      required: ['key'],
    },
  },
  {
    name: 'get_knowledge',
    description: 'Read the prediction knowledge base. Omit topic for an index; pass a topic for that document.',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', description: 'e.g. prediction-playbook, brti-60s-settlement' } },
    },
  },
  {
    name: 'get_prediction_review',
    description: 'Daily review packet: the dashboard\'s right/wrong prediction calls with confidence buckets, per-series accuracy, paper P&L, feature averages for hits vs misses, and recent misses. Run this once a day before deciding whether to recalibrate.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Look-back window in days (1-14)', default: 1 },
      },
    },
  },
  {
    name: 'submit_model_update',
    description: 'Write reviewed calibration back to the dashboard prediction model. Only model numbers are written (w0 bias, w1 order flow, w2 YES momentum, w3 spot momentum); no orders or keys. The dashboard applies a newer version on its next load.',
    inputSchema: {
      type: 'object',
      properties: {
        series: { type: 'string', enum: SERIES, description: 'Series to update', default: 'KXBTC15M' },
        w0: { type: 'number', description: 'Intercept / bias (-1.8 to 1.8)' },
        w1: { type: 'number', description: 'Order-flow imbalance weight (-3.5 to 3.5)' },
        w2: { type: 'number', description: 'YES% 60s momentum weight (-2.5 to 2.5)' },
        w3: { type: 'number', description: 'Spot 60s momentum weight (-2.5 to 2.5)' },
        note: { type: 'string', description: 'Short reason for the change, stored with the model' },
      },
    },
  },
];

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });
}

function rpcResult(id, result, extra) {
  return json({ jsonrpc: '2.0', id: id ?? null, result }, 200, extra);
}

function rpcError(id, code, message, extra) {
  return json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, 200, extra);
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a || ''));
  const y = enc.encode(String(b || ''));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function expectedToken(env) {
  return env.MCP_TOKEN || env.VAULT_TOKEN || '';
}

function authorized(request, env, url) {
  const want = expectedToken(env);
  if (!want) return false;
  const auth = request.headers.get('Authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const header = (request.headers.get('X-MCP-Token') || '').trim();
  const query = (url.searchParams.get('token') || '').trim();
  return safeEqual(bearer || header || query, want);
}

function num(v) {
  const n = parseFloat(v);
  return isFinite(n) ? n : null;
}

// Kalshi's newer payloads use dollar strings (0.46) and *_fp float strings.
// Older payloads used integer cents. Normalize everything to cents.
function centsFromDollars(v) {
  const n = num(v);
  if (n == null) return null;
  return n <= 1 ? +(n * 100).toFixed(2) : +n.toFixed(2);
}

async function kalshiGet(path) {
  const errors = [];
  for (const base of KALSHI_BASES) {
    try {
      const res = await fetch(base + path, { headers: { Accept: 'application/json' } });
      if (!res.ok) { errors.push(`${base}: HTTP ${res.status}`); continue; }
      return await res.json();
    } catch (e) {
      errors.push(`${base}: ${e && e.message || 'failed'}`);
    }
  }
  throw new Error('Kalshi unavailable — ' + errors.join(' | '));
}

function parseTarget(m) {
  for (const v of [m.floor_strike, m.cap_strike, m.strike_price]) {
    const n = num(v);
    if (n !== null && n > 100) return n;
  }
  return null;
}

function normalizeMarkets(data, now) {
  return ((data && data.markets) || [])
    .map(m => {
      const closeMs = Date.parse(m.close_time);
      if (!isFinite(closeMs)) return null;
      return {
        ticker: m.ticker,
        title: m.title || m.subtitle || m.ticker,
        status: m.status,
        openMs: isFinite(Date.parse(m.open_time)) ? Date.parse(m.open_time) : closeMs - 15 * 60 * 1000,
        closeMs,
        target: parseTarget(m),
        subtitle: m.yes_sub_title || m.no_sub_title || '',
        yesBid: centsFromDollars(m.yes_bid_dollars) ?? num(m.yes_bid),
        yesAsk: centsFromDollars(m.yes_ask_dollars) ?? num(m.yes_ask),
        lastPrice: centsFromDollars(m.last_price_dollars) ?? num(m.last_price),
        volume: num(m.volume_fp) ?? num(m.volume),
        openInterest: num(m.open_interest_fp) ?? num(m.open_interest),
      };
    })
    .filter(m => m && m.closeMs > now)
    .sort((a, b) => a.closeMs - b.closeMs);
}

async function getOpenMarkets(series, limit) {
  const s = series || 'KXBTC15M';
  const lim = Math.max(1, Math.min(50, Number(limit) || 10));
  const data = await kalshiGet(`/markets?status=open&series_ticker=${encodeURIComponent(s)}&limit=${lim}`);
  const markets = normalizeMarkets(data, Date.now());
  return { series: s, count: markets.length, markets };
}

function parseOrderbook(data, ticker) {
  const root = (data && (data.orderbook_fp || data.orderbook)) || data || {};
  const legacy = Array.isArray(root.yes) || Array.isArray(root.no);
  const yesArr = legacy ? root.yes : (root.yes_dollars || root.yes);
  const noArr = legacy ? root.no : (root.no_dollars || root.no);

  const read = (arr) => (Array.isArray(arr) ? arr : [])
    .map(e => {
      const p = Array.isArray(e) ? num(e[0]) : num(e.price);
      const s = Array.isArray(e) ? num(e[1]) : num(e.size);
      if (p == null || s == null) return null;
      return { price: p <= 1 ? p * 100 : p, size: s };
    })
    .filter(Boolean);

  const yes = read(yesArr).sort((a, b) => b.price - a.price);
  const no = read(noArr).sort((a, b) => b.price - a.price);

  const bestYesBid = yes.length ? yes[0].price : null;
  const bestNoBid = no.length ? no[0].price : null;
  const bestYesAsk = bestNoBid != null ? 100 - bestNoBid : null;
  const mid = bestYesBid != null && bestYesAsk != null ? (bestYesBid + bestYesAsk) / 2 : null;
  const spread = mid != null ? bestYesAsk - bestYesBid : null;

  return {
    ticker,
    yesPct: mid,
    noPct: mid != null ? 100 - mid : null,
    bestYesBid,
    bestYesAsk,
    mid,
    spread,
    yesBids: yes.slice(0, 10),
    yesAsks: no.slice(0, 10).map(l => ({ price: 100 - l.price, size: l.size })),
    depth: {
      yesBidTop5: yes.slice(0, 5).reduce((a, l) => a + l.size, 0),
      yesAskTop5: no.slice(0, 5).reduce((a, l) => a + l.size, 0),
    },
  };
}

async function getOrderbook(ticker) {
  if (!ticker) throw new Error('ticker is required');
  const key = encodeURIComponent(ticker);
  let data;
  try {
    data = await kalshiGet(`/markets/${key}/orderbook`);
  } catch (e) {
    // Some tickers expose the book through the market payload.
    const m = await kalshiGet(`/markets/${key}`);
    data = (m && m.market && m.market.orderbook) || m;
  }
  return parseOrderbook(data, ticker);
}

async function getWindow(series) {
  const list = await getOpenMarkets(series, 20);
  const market = list.markets[0];
  if (!market) return { series: list.series, market: null, note: 'No open market right now.' };

  const ob = await getOrderbook(market.ticker);
  const now = Date.now();
  const minutesIn = Math.max(0, (now - market.openMs) / 60000);
  const minutesLeft = Math.max(0, (market.closeMs - now) / 60000);
  const yesPct = ob.yesPct;

  return {
    series: list.series,
    ticker: market.ticker,
    title: market.title,
    target: market.target,
    openTime: new Date(market.openMs).toISOString(),
    closeTime: new Date(market.closeMs).toISOString(),
    minutesIn: +minutesIn.toFixed(2),
    minutesLeft: +minutesLeft.toFixed(2),
    yesPct,
    noPct: ob.noPct,
    bestYesBid: ob.bestYesBid,
    bestYesAsk: ob.bestYesAsk,
    spread: ob.spread,
    dipZone: yesPct != null && yesPct >= 25 && yesPct <= 30,
    highRiskWatch: yesPct != null && yesPct > 2 && yesPct < 5,
    lateWindowNoNewBids: minutesLeft <= 4,
    orderbook: ob,
  };
}

function predict(ob) {
  const bidVol = ob.depth ? ob.depth.yesBidTop5 : 0;
  const askVol = ob.depth ? ob.depth.yesAskTop5 : 0;
  if (ob.yesPct == null || !(bidVol > 0) || !(askVol > 0)) {
    return {
      actionable: false,
      reason: 'One-sided or empty book — no prediction.',
      yesPct: ob.yesPct,
    };
  }
  const total = bidVol + askVol;
  const imbalance = (bidVol - askVol) / total;
  const p = Math.max(0.05, Math.min(0.95, 0.5 + 0.45 * imbalance));
  const up = p >= 0.5;
  const pct = Math.round((up ? p : 1 - p) * 100);
  return {
    direction: up ? 'spike' : 'drop',
    probabilityPct: pct,
    vote: up ? 'TRUE' : 'FALSE',
    actionable: pct > 55,
    floorPct: 55,
    imbalancePct: Math.round(imbalance * 100),
    bidVolumeTop5: bidVol,
    askVolumeTop5: askVol,
    paperVoteUsd: 1,
    yesPct: ob.yesPct,
    note: pct <= 55 ? 'Below the 56% floor: hide and do not log.' : 'Above the floor: log a $1 paper vote.',
  };
}

async function getPrediction(series) {
  const list = await getOpenMarkets(series, 5);
  const market = list.markets[0];
  if (!market) return { series: list.series, market: null, note: 'No open market right now.' };
  const ob = await getOrderbook(market.ticker);
  return {
    series: list.series,
    ticker: market.ticker,
    closeTime: new Date(market.closeMs).toISOString(),
    minutesLeft: +Math.max(0, (market.closeMs - Date.now()) / 60000).toFixed(2),
    ...predict(ob),
  };
}

const ASSETS = {
  BTC: { coinbase: 'BTC-USD', kraken: 'XBTUSD', bitstamp: 'btcusd' },
  ETH: { coinbase: 'ETH-USD', kraken: 'ETHUSD', bitstamp: 'ethusd' },
  SOL: { coinbase: 'SOL-USD', kraken: 'SOLUSD', bitstamp: 'solusd' },
};

async function timedJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function getReferencePrice(asset) {
  const sym = String(asset || 'BTC').toUpperCase();
  const map = ASSETS[sym];
  if (!map) throw new Error('asset must be BTC, ETH or SOL');

  const out = { asset: sym, exchanges: {}, errors: [] };
  const tasks = [
    timedJson(`https://api.coinbase.com/v2/prices/${map.coinbase}/spot`)
      .then(d => { const v = num(d && d.data && d.data.amount); if (v != null) out.exchanges.coinbase = v; })
      .catch(e => out.errors.push('coinbase: ' + e.message)),
    timedJson(`https://api.kraken.com/0/public/Ticker?pair=${map.kraken}`)
      .then(d => {
        const res = d && d.result;
        const first = res && res[Object.keys(res)[0]];
        const v = first ? num(first.c && first.c[0]) : null;
        if (v != null) out.exchanges.kraken = v;
      })
      .catch(e => out.errors.push('kraken: ' + e.message)),
    timedJson(`https://www.bitstamp.net/api/v2/ticker/${map.bitstamp}/`)
      .then(d => { const v = num(d && d.last); if (v != null) out.exchanges.bitstamp = v; })
      .catch(e => out.errors.push('bitstamp: ' + e.message)),
  ];
  await Promise.all(tasks);

  const vals = Object.values(out.exchanges).filter(v => typeof v === 'number');
  out.composite = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  out.exchangeCount = vals.length;

  // Kraken trades over the trailing 60 seconds -> simple average (BRTI-like proxy)
  try {
    const since = Math.floor(Date.now() / 1000) - 60;
    const d = await timedJson(`https://api.kraken.com/0/public/Trades?pair=${map.kraken}&since=${since}`);
    const res = d && d.result;
    const arr = res && res[Object.keys(res).find(k => k !== 'last')];
    const prices = (Array.isArray(arr) ? arr : []).map(t => num(t[0])).filter(v => v != null);
    if (prices.length) {
      out.kraken60sAvg = prices.reduce((a, b) => a + b, 0) / prices.length;
      out.kraken60sSamples = prices.length;
    }
  } catch (e) {
    out.errors.push('kraken trades: ' + e.message);
  }

  return out;
}

async function getDipSignal(series) {
  const w = await getWindow(series);
  if (!w.market && !w.ticker) return w;
  const yes = w.yesPct;
  return {
    series: w.series,
    ticker: w.ticker,
    minutesIn: w.minutesIn,
    minutesLeft: w.minutesLeft,
    yesPct: yes,
    noPct: w.noPct,
    flags: {
      firstTwoMinutes: w.minutesIn <= 2,
      dipZone25to30: w.dipZone,
      highRiskWatch2to5: w.highRiskWatch,
      noNewBidsLast4Min: w.lateWindowNoNewBids,
      belowPredictionFloor: yes != null ? yes <= 55 : null,
    },
    rules: [
      'If either side accelerates to $120 but not more in the first 2 minutes, watch for a potential dip and call it.',
      'Bid when the lowest % stabilises at resistance.',
      'If price accelerates over $120 either side, enter no later than 72%, hold to 90%, then cash unless the last 5 minutes show high probability (recheck every 30s).',
      'Dip potential 5%-2% is high-risk: watch for steady resistance.',
      'Minutes 3-8: if an active bid loses 45%, re-check the graph; if the loss is real, cash the remainder.',
      'No new bids in the last 4 minutes. Hold or cash only.',
      'Ignore predictions at 55% and below.',
    ],
  };
}

async function vaultList(env) {
  if (!env.VAULT) throw new Error('Vault not configured');
  const out = [];
  let cursor;
  do {
    const page = await env.VAULT.list({ prefix: KEY_PREFIX, cursor, limit: 1000 });
    for (const k of page.keys) out.push(k.name.slice(KEY_PREFIX.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort();
  return { count: out.length, keys: out };
}

async function vaultGet(env, key) {
  if (!env.VAULT) throw new Error('Vault not configured');
  if (!key || key.includes('..') || key.startsWith('/')) throw new Error('invalid key');
  const stored = await env.VAULT.getWithMetadata(KEY_PREFIX + key, { type: 'text' });
  if (stored.value == null) throw new Error('not found: ' + key);
  return {
    key,
    updatedAt: stored.metadata && stored.metadata.updatedAt || null,
    size: stored.value.length,
    value: stored.value,
  };
}

async function getKnowledge(env, topic) {
  const t = String(topic || '').trim().replace(/^knowledge\//, '').replace(/\.md$/, '');
  if (t) {
    const doc = await vaultGet(env, `knowledge/${t}.md`);
    return { topic: t, ...doc };
  }
  const list = await vaultList(env);
  const keys = list.keys.filter(k => k.startsWith('knowledge/'));
  let index = null;
  try {
    const idx = await vaultGet(env, 'knowledge/index.json');
    index = idx.value;
  } catch (_) { /* index optional */ }
  return {
    topics: keys
      .filter(k => k.endsWith('.md'))
      .map(k => k.slice('knowledge/'.length).replace(/\.md$/, '')),
    keys,
    index,
  };
}

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function hitRatePct(t) {
  const n = t ? (t.n != null ? t.n : t.calls) : 0;
  return n ? Math.round((t.hits / n) * 100) : null;
}

function avgOrNull(arr) {
  return arr && arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(4) : null;
}

function confidenceBucket(pct) {
  if (pct == null) return null;
  if (pct <= 60) return '56-60';
  if (pct <= 70) return '61-70';
  if (pct <= 80) return '71-80';
  return '81-100';
}

async function listJournalSnapshots(env) {
  if (!env.VAULT) throw new Error('Vault not configured');
  const out = [];
  const byClient = new Map();
  let cursor;
  do {
    const page = await env.VAULT.list({ prefix: REVIEW_PREFIX, cursor, limit: 1000 });
    for (const k of page.keys) {
      const v = await env.VAULT.get(k.name, { type: 'json' });
      if (!v || !v.clientId) continue;
      const prev = byClient.get(v.clientId);
      // Legacy keys were one-per-series and held the same log; keep only the
      // newest snapshot for each browser so calls are never counted twice.
      if (!prev || (Number(v.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
        byClient.set(v.clientId, v);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && byClient.size < 200);
  for (const v of byClient.values()) out.push(v);
  return out;
}

async function getPredictionReview(env, args) {
  const a = args || {};
  const days = Math.max(1, Math.min(14, Number(a.days) || 1));
  const cutoff = Date.now() - days * 86400000;
  const snaps = await listJournalSnapshots(env);

  const totals = { clients: 0, calls: 0, hits: 0, miss: 0, paper: 0 };
  const bySeries = {};
  const buckets = {};
  const holds = { rows: [], checks: 0, crossed: 0 };
  const recent = [];
  const clientModels = [];
  let latest = 0;

  for (const snap of snaps) {
    if (!snap || !isFinite(snap.updatedAt) || snap.updatedAt < cutoff) continue;
    const hasLog = Array.isArray(snap.log) && snap.log.length > 0;
    const hasDaily = snap.daily && Object.keys(snap.daily).length > 0;
    const h = snap.holds;
    if (h) {
      holds.checks += Number(h.checks) || 0; // base-rate counts are all-time
      holds.crossed += Number(h.crossed) || 0;
      for (const r of (h.rows || [])) if (r.t >= cutoff) holds.rows.push(r);
    }
    if (!hasLog && !hasDaily) continue; // empty snapshots (smoke tests, idle tabs)
    totals.clients += 1;
    latest = Math.max(latest, snap.updatedAt);
    if (snap.weights && Object.keys(snap.weights).length) {
      clientModels.push({
        clientId: snap.clientId,
        series: snap.series,
        weights: snap.weights,
        updatedAt: new Date(snap.updatedAt).toISOString(),
      });
    }

    const daily = snap.daily && typeof snap.daily === 'object' ? snap.daily : {};
    let hadDaily = false;
    for (const [day, b] of Object.entries(daily)) {
      const end = Date.parse(day + 'T23:59:59.999Z');
      if (!isFinite(end) || end < cutoff) continue;
      hadDaily = true;
      totals.calls += Number(b.n) || 0;
      totals.hits += Number(b.hits) || 0;
      totals.miss += Number(b.miss) || 0;
      totals.paper += Number(b.paper) || 0;
      for (const [s, v] of Object.entries(b.series || {})) {
        const t = bySeries[s] || (bySeries[s] = { n: 0, hits: 0, miss: 0 });
        t.n += Number(v.n) || 0;
        t.hits += Number(v.hits) || 0;
        t.miss += Number(v.miss) || 0;
      }
      for (const [k, v] of Object.entries(b.buckets || {})) {
        const t = buckets[k] || (buckets[k] = { n: 0, hits: 0, miss: 0 });
        t.n += Number(v.n) || 0;
        t.hits += Number(v.hits) || 0;
        t.miss += Number(v.miss) || 0;
      }
    }

    for (const r of (snap.log || [])) {
      if (!r || !isFinite(r.t) || r.t < cutoff) continue;
      const series = r.s || snap.series;
      recent.push({ ...r, series });
      if (hadDaily || typeof r.hit !== 'boolean') continue;
      // Older snapshot without daily roll-up: derive the summary from rows.
      totals.calls += 1;
      if (r.hit) totals.hits += 1; else totals.miss += 1;
      if (r.paper && isFinite(r.paper.pnl)) totals.paper += Number(r.paper.pnl) || 0;
      const st = bySeries[series] || (bySeries[series] = { n: 0, hits: 0, miss: 0 });
      st.n += 1;
      if (r.hit) st.hits += 1; else st.miss += 1;
      const bk = confidenceBucket(r.start);
      if (bk) {
        const bt = buckets[bk] || (buckets[bk] = { n: 0, hits: 0, miss: 0 });
        bt.n += 1;
        if (r.hit) bt.hits += 1; else bt.miss += 1;
      }
    }
  }

  const hitFeats = { imb: [], yesMom: [], refMom: [] };
  const missFeats = { imb: [], yesMom: [], refMom: [] };
  for (const r of recent) {
    if (!r.feats || typeof r.feats !== 'object') continue;
    const target = r.hit === true ? hitFeats : r.hit === false ? missFeats : null;
    if (!target) continue;
    for (const k of ['imb', 'yesMom', 'refMom']) {
      if (isFinite(r.feats[k])) target[k].push(Number(r.feats[k]));
    }
  }

  const recentMisses = recent
    .filter(r => r.hit === false)
    .sort((a, b) => b.t - a.t)
    .slice(0, 20)
    .map(r => ({
      t: new Date(r.t).toISOString(),
      series: r.series,
      confidencePct: r.start,
      direction: r.dir,
      movePct: r.movePct,
      paperPnl: r.paper ? r.paper.pnl : null,
      feats: r.feats || null,
    }));

  const seriesOut = {};
  for (const [s, t] of Object.entries(bySeries)) {
    seriesOut[s] = { calls: t.n, hits: t.hits, miss: t.miss, hitRatePct: hitRatePct(t) };
  }
  const calibration = {};
  for (const k of ['56-60', '61-70', '71-80', '81-100']) {
    const t = buckets[k];
    calibration[k] = t ? { calls: t.n, hits: t.hits, miss: t.miss, hitRatePct: hitRatePct(t) } : null;
  }

  const reviewedWeights = {};
  for (const s of SERIES) {
    const stored = await env.VAULT.getWithMetadata(MODEL_PREFIX + s, { type: 'text' });
    let model = null;
    if (stored.value) {
      try { model = JSON.parse(stored.value); } catch (_) { model = null; }
    }
    reviewedWeights[s] = model;
  }

  return {
    windowDays: days,
    generatedAt: new Date().toISOString(),
    latestSnapshotAt: latest ? new Date(latest).toISOString() : null,
    totals: {
      clients: totals.clients,
      calls: totals.calls,
      hits: totals.hits,
      miss: totals.miss,
      accuracyPct: hitRatePct(totals),
      paperPnl: +totals.paper.toFixed(2),
    },
    bySeries: seriesOut,
    calibrationByConfidence: calibration,
    featureContrast: {
      hits: { imb: avgOrNull(hitFeats.imb), yesMom: avgOrNull(hitFeats.yesMom), refMom: avgOrNull(hitFeats.refMom) },
      miss: { imb: avgOrNull(missFeats.imb), yesMom: avgOrNull(missFeats.yesMom), refMom: avgOrNull(missFeats.refMom) },
      note: 'Compare hit vs miss averages. A signal only has edge when its hit average is clearly better aligned with the voted direction than its miss average.',
    },
    recentMisses,
    holdAdvice: {
      calls: holds.rows.length,
      flipped: holds.rows.filter(r => r.flipped).length,
      baseRatePct: holds.checks ? Math.round((holds.crossed / holds.checks) * 100) : null,
      recentWrong: holds.rows.filter(r => !r.flipped).sort((a, b) => b.t - a.t).slice(0, 20),
    },
    dashboardWeights: clientModels.slice(-20),
    reviewedWeights,
    reviewChecklist: [
      'Check calibration first: 56-60% calls should land near 50/50; 71%+ should be clearly above 60%.',
      'Compare hit vs miss feature averages: if a signal does not separate hits from misses, its weight should shrink.',
      'Read recent misses for repeated patterns (same direction, same minute of the window, same momentum sign).',
      'Change weights only when a pattern repeats across at least 20 calls; smaller samples overfit.',
      'Write the result back with submit_model_update for that series and a short note.',
    ],
    howToWriteBack: 'submit_model_update({series, w0, w1, w2, w3, note}). Ranges: w0 -1.8..1.8, w1 -3.5..3.5, w2/w3 -2.5..2.5. The dashboard applies the newest version on its next load.',
    dailyRoutine: 'Once a day: call get_prediction_review({days:1}), inspect the packet, then submit_model_update only when a signal is clearly miscalibrated. This is a Claude Desktop routine, not a server-side cron.',
  };
}

async function submitModelUpdate(env, args) {
  if (!env.VAULT) throw new Error('Vault not configured');
  const a = args || {};
  const series = SERIES.includes(a.series) ? a.series : 'KXBTC15M';
  const key = MODEL_PREFIX + series;
  const prev = (await env.VAULT.get(key, { type: 'json' })) || {};
  const pick = (v, fallback, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? clampNum(n, lo, hi) : fallback;
  };
  const hasWeight = ['w0', 'w1', 'w2', 'w3'].some(k => Number.isFinite(Number(a[k])));
  const note = String(a.note || '').slice(0, 500);
  if (!hasWeight && !note) throw new Error('Provide at least one weight (w0-w3) or a note.');

  const model = {
    w0: pick(a.w0, Number.isFinite(Number(prev.w0)) ? Number(prev.w0) : 0, -1.8, 1.8),
    w1: pick(a.w1, Number.isFinite(Number(prev.w1)) ? Number(prev.w1) : 1.8, -3.5, 3.5),
    w2: pick(a.w2, Number.isFinite(Number(prev.w2)) ? Number(prev.w2) : 0, -2.5, 2.5),
    w3: pick(a.w3, Number.isFinite(Number(prev.w3)) ? Number(prev.w3) : 0, -2.5, 2.5),
    version: Date.now(),
    updatedAt: new Date().toISOString(),
    source: 'claude-desktop-review',
    note: note || String(prev.note || ''),
  };

  await env.VAULT.put(key, JSON.stringify(model), {
    metadata: { updatedAt: model.version, series },
  });

  const hkey = `pred:review:${series}`;
  const history = (await env.VAULT.get(hkey, { type: 'json' })) || [];
  history.unshift({
    version: model.version,
    updatedAt: model.updatedAt,
    w0: model.w0,
    w1: model.w1,
    w2: model.w2,
    w3: model.w3,
    note: model.note,
  });
  await env.VAULT.put(hkey, JSON.stringify(history.slice(0, 20)));

  return {
    ok: true,
    series,
    model,
    appliedOnNextLoad: true,
    note: 'The dashboard picks this up on its next load (or within 30s when a tab becomes visible).',
  };
}

async function callTool(env, name, args) {
  const a = args || {};
  switch (name) {
    case 'list_markets':
      return getOpenMarkets(a.series, a.limit);
    case 'get_orderbook':
      return getOrderbook(a.ticker);
    case 'get_window':
      return getWindow(a.series);
    case 'get_prediction':
      return getPrediction(a.series);
    case 'get_reference_price':
      return getReferencePrice(a.asset);
    case 'get_dip_signal':
      return getDipSignal(a.series);
    case 'vault_list':
      return vaultList(env);
    case 'vault_get':
      return vaultGet(env, a.key);
    case 'get_knowledge':
      return getKnowledge(env, a.topic);
    case 'get_prediction_review':
      return getPredictionReview(env, a);
    case 'submit_model_update':
      return submitModelUpdate(env, a);
    default:
      throw new Error('Unknown tool: ' + name);
  }
}

async function handleMessage(msg, env) {
  const method = msg && msg.method;
  const id = msg && msg.id;

  if (!msg || msg.jsonrpc !== '2.0' || !method) {
    return { error: { code: -32600, message: 'Invalid Request' }, id: id ?? null };
  }

  if (method === 'initialize') {
    const requested = msg.params && msg.params.protocolVersion;
    return {
      id,
      result: {
        protocolVersion: requested || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'Kalshi 15m scalp tools. Predictions at or below 55% are not actionable. No order placement tools are exposed. For the daily review loop call get_prediction_review, then optionally submit_model_update with reviewed weights for one series.',
      },
    };
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null; // notification, no response
  }

  if (method === 'ping') return { id, result: {} };

  if (method === 'tools/list') return { id, result: { tools: TOOLS } };

  if (method === 'tools/call') {
    const p = msg.params || {};
    if (!p.name) return { error: { code: -32602, message: 'params.name is required' }, id };
    try {
      const result = await callTool(env, p.name, p.arguments);
      return {
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        },
      };
    } catch (e) {
      return {
        id,
        result: {
          content: [{ type: 'text', text: String(e && e.message || e) }],
          isError: true,
        },
      };
    }
  }

  if (method === 'resources/list') return { id, result: { resources: [] } };
  if (method === 'prompts/list') return { id, result: { prompts: [] } };

  return { error: { code: -32601, message: 'Method not found: ' + method }, id };
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  if (!expectedToken(env)) {
    return json({ error: 'MCP not configured: set MCP_TOKEN or VAULT_TOKEN' }, 503);
  }
  if (!authorized(request, env, url)) {
    return json({ error: 'unauthorized: send Authorization: Bearer <token>' }, 401);
  }

  if (method === 'GET' || method === 'HEAD') {
    return json({
      name: 'kalshi-scalp-mcp',
      transport: 'streamable-http',
      protocolVersion: PROTOCOL_VERSION,
      endpoint: '/mcp',
      usage: 'POST JSON-RPC 2.0 here. Initialize first, then tools/list and tools/call.',
      tools: TOOLS.map(t => t.name),
    }, 200);
  }

  if (method !== 'POST') {
    return json({ error: 'method not allowed' }, 405, { Allow: 'POST, GET, HEAD, OPTIONS' });
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 512 * 1024) return json({ error: 'payload too large' }, 413);
    body = JSON.parse(raw);
  } catch (_) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 200);
  }

  const sessionId = crypto.randomUUID();
  const extra = { 'Mcp-Session-Id': sessionId };

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } }, 200, extra);
    }
    const responses = [];
    for (const msg of body) {
      const r = await handleMessage(msg, env);
      if (r) {
        responses.push(r.error
          ? { jsonrpc: '2.0', id: r.id, error: r.error }
          : { jsonrpc: '2.0', id: r.id, result: r.result });
      }
    }
    if (responses.length === 0) return new Response(null, { status: 202, headers: { ...CORS, ...extra } });
    return json(responses, 200, extra);
  }

  const r = await handleMessage(body, env);
  if (!r) return new Response(null, { status: 202, headers: { ...CORS, ...extra } });
  if (r.error) return rpcError(r.id, r.error.code, r.error.message, extra);
  return rpcResult(r.id, r.result, extra);
}
